'use client';

import { useEffect, useRef, useState } from 'react';
import { FileText, Film, Image as ImageIcon, Mic, Search, Square, Upload, Volume2 } from 'lucide-react';
import { api } from '@/lib/api';
import './media.css';

type Config = { projects: string[]; ocr: boolean; speech: boolean; maxBytes: number; limit: number };
type Part = { location: string; text: string };
type Source = { id: string; kind: string; title: string; created: number; count: number };
type Preview = {
  proof: string;
  preview: { id: string; kind: string; parts: Part[]; notes: string[]; expires: number };
};
type Results = {
  hits: (Part & { source: string; title: string; kind: string })[];
  comparisons: { field: string; values: Record<string, string[]>; different: boolean }[];
  target?: string;
  proof?: string;
};
type Answer = { answer: string; references: number[] };

function ReadAloud({ text }: { text: string }) {
  const [error, setError] = useState('');
  const [speaking, setSpeaking] = useState(false);
  useEffect(
    () => () => {
      if (speaking) window.speechSynthesis?.cancel();
    },
    [speaking, text],
  );
  function speak() {
    const synth = window.speechSynthesis;
    if (speaking) {
      synth?.cancel();
      setSpeaking(false);
      return;
    }
    const local = synth?.getVoices().filter((v) => v.localService) || [];
    const voice = local.find((v) => v.lang.startsWith(navigator.language.split('-')[0])) || local[0];
    if (!voice || !window.SpeechSynthesisUtterance) {
      setError('No on-device voice available.');
      return;
    }
    const utterance = new window.SpeechSynthesisUtterance(text);
    utterance.voice = voice;
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => {
      setSpeaking(false);
      setError('Playback stopped.');
    };
    setError('');
    setSpeaking(true);
    synth.cancel();
    synth.speak(utterance);
  }
  return (
    <>
      <button className="btn small" onClick={speak}>
        <Volume2 size={14} />
        {speaking ? 'Stop reading' : 'Read aloud'}
      </button>
      {error && <small role="status">{error}</small>}
    </>
  );
}

function Recorder({
  disabled,
  onClip,
  onActive,
}: {
  disabled: boolean;
  onActive: (active: boolean) => void;
  onClip: (file: File) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [warning, setWarning] = useState('');
  const [pending, setPending] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
      const current = recorder.current;
      if (current) {
        current.onstop = null;
        if (current.state === 'recording') current.stop();
        current.stream.getTracks().forEach((t) => t.stop());
      }
    },
    [],
  );
  async function begin() {
    const id = ++generation.current;
    setWarning('');
    setPending(true);
    onActive(true);
    let stream: MediaStream | undefined;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw Error();
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (id !== generation.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const rec = new MediaRecorder(stream);
      recorder.current = rec;
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };
      rec.onstop = () => {
        rec.stream.getTracks().forEach((t) => t.stop());
        if (id !== generation.current) return;
        setRecording(false);
        recorder.current = null;
        onActive(false);
        onClip(new File(chunks, 'Voice note', { type: rec.mimeType }));
      };
      rec.start();
      setRecording(true);
    } catch {
      stream?.getTracks().forEach((t) => t.stop());
      onActive(false);
      setWarning('Microphone unavailable. Allow access over HTTPS or upload a recording.');
    } finally {
      setPending(false);
    }
  }
  useEffect(() => {
    if (!recording) return;
    const timer = setTimeout(() => {
      if (recorder.current?.state === 'recording') recorder.current.stop();
    }, 55000);
    return () => clearTimeout(timer);
  }, [recording]);
  return (
    <>
      <button
        className="btn"
        disabled={pending || (disabled && !recording)}
        onClick={() => (recording ? recorder.current?.stop() : void begin())}
      >
        {recording ? <Square size={15} /> : <Mic size={15} />}
        {recording ? 'Stop recording' : 'Record voice'}
      </button>
      {recording && <small role="status">Recording · stops after 55 seconds</small>}
      {warning && <small role="alert">{warning}</small>}
    </>
  );
}

function Workspace({ project, config }: { project: string; config: Config }) {
  const [sources, setSources] = useState<Source[]>([]);
  const [preview, setPreview] = useState<Preview>();
  const [selected, setSelected] = useState<number[]>([]);
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [open, setOpen] = useState<{ id: string; parts: Part[] }>();
  const [remove, setRemove] = useState('');
  const [question, setQuestion] = useState('');
  const [brain, setBrain] = useState(false);
  const [results, setResults] = useState<Results>();
  const [answer, setAnswer] = useState<Answer>();
  const controller = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const [capturing, setCapturing] = useState(false);
  const locked = !!busy || capturing;
  function post<T>(action: string, extra: Record<string, unknown> = {}) {
    return api<T>('/api/media', {
      method: 'POST',
      body: { action, project, ...extra },
      signal: controller.current?.signal,
    });
  }
  async function job(label: string, fn: () => Promise<void>) {
    if (controller.current) return;
    const token = new AbortController();
    controller.current = token;
    setBusy(label);
    setError('');
    setNotice('');
    try {
      await fn();
    } catch (e) {
      if (!token.signal.aborted) setError((e as Error).message);
    } finally {
      if (controller.current === token) {
        controller.current = null;
        setBusy('');
      }
    }
  }
  function refresh() {
    return job('Loading sources', async () => setSources((await post<{ sources: Source[] }>('list')).sources));
  }
  useEffect(() => {
    void refresh();
    return () => {
      controller.current?.abort();
      controller.current = null;
    };
  }, []);
  function clearSearch() {
    setResults(undefined);
    setAnswer(undefined);
  }
  function choose(next?: File) {
    setPreview(undefined);
    setSelected([]);
    setFile(next);
    setNotice('');
    setError('');
    setTitle(next?.name.slice(0, 100) || '');
    if (input.current) input.current.value = '';
  }
  function analyze() {
    if (!file) return;
    if (file.size > config.maxBytes) {
      setError('Choose a file under 12 MiB.');
      return;
    }
    void job('Analyzing locally', async () => {
      const raw = /\.(md|txt|csv)$/i.test(file.name) ? file.slice(0, file.size, 'text/plain') : file;
      const value = await api<Preview>('/api/media/inspect?project=' + encodeURIComponent(project), {
        method: 'POST',
        body: raw,
        raw: true,
        signal: controller.current?.signal,
      });
      setPreview(value);
      setFile(undefined);
      setSelected([]);
    });
  }
  function save() {
    void job('Saving excerpts', async () => {
      const data = await post<{ sources: Source[] }>('save', { ...preview, selected, title, consent: true });
      choose();
      setSources(data.sources);
      clearSearch();
      setNotice('Selected excerpts saved.');
    });
  }
  function forget(id: string) {
    void job('Removing source', async () => {
      const data = await post<{ sources: Source[] }>('forget', { id });
      setSources(data.sources);
      setOpen(undefined);
      clearSearch();
      setRemove('');
      setNotice('Source removed.');
    });
  }
  function search() {
    clearSearch();
    void job('Comparing sources', async () => setResults(await post<Results>('search', { question, brain })));
  }
  function ask() {
    setAnswer(undefined);
    void job('Preparing cited answer', async () =>
      setAnswer(
        await post<Answer>('answer', { question, consent: true, target: results?.target, proof: results?.proof }),
      ),
    );
  }
  return (
    <>
      <div className="ml-status" aria-live="polite">
        {busy && <span>{busy}…</span>}
        {notice && <span>{notice}</span>}
        {error && <span role="alert">{error}</span>}
      </div>
      <div className="ml-grid">
        <div>
          <section className="panel">
            <div className="panel-head">
              <h2>Analyze media</h2>
              <small>Local processing</small>
            </div>
            <div className="panel-body">
              <div className="ml-picker">
                <div className="ml-line">
                  <ImageIcon />
                  <FileText />
                  <Mic />
                  <Film />
                </div>
                <strong>
                  {file?.name || (preview ? 'Review excerpts' : 'Choose a file or record your voice')}
                </strong>
                <small>PNG, JPEG, PDF, TXT, MD, CSV, WAV, MP3, OGG, MP4, M4A or WebM</small>
                <small>12 MiB · 16 MP · 8 pages · 60 seconds</small>
                <input
                  ref={input}
                  type="file"
                  hidden
                  aria-label="Media file"
                  accept=".png,.jpg,.jpeg,.pdf,.txt,.md,.csv,.wav,.mp3,.ogg,.mp4,.m4a,.webm"
                  onChange={(e) => choose(e.target.files?.[0])}
                />
                <div className="btn-row">
                  <button className="btn" disabled={locked} onClick={() => input.current?.click()}>
                    <Upload size={15} /> Choose file
                  </button>
                  {config.speech && <Recorder disabled={!!busy} onClip={choose} onActive={setCapturing} />}
                  {file && (
                    <button className="btn primary" disabled={locked} onClick={analyze}>
                      Analyze file
                    </button>
                  )}
                </div>
              </div>
              <p className="muted small">
                The gateway discards the original after processing. Only excerpts you select and save enter the
                local project library. Check for private details and transcription errors.
              </p>
              {preview && (
                <div className="ml-review">
                  <h3>
                    {preview.preview.kind} · Preview expires{' '}
                    {new Date(preview.preview.expires * 1000).toLocaleTimeString()}
                  </h3>
                  {preview.preview.notes.map((note) => (
                    <p key={note} className="small">
                      {note}
                    </p>
                  ))}
                  {preview.preview.parts.map((part, i) => (
                    <article key={i}>
                      <label className="ml-line">
                        <input
                          type="checkbox"
                          checked={selected.includes(i)}
                          disabled={locked}
                          onChange={(e) =>
                            setSelected(e.target.checked ? [...selected, i] : selected.filter((n) => n !== i))
                          }
                        />
                        {part.location}
                      </label>
                      <pre>{part.text}</pre>
                      <div className="btn-row">
                        <ReadAloud text={part.text} />
                        {part.location.startsWith('Audio') && (
                          <button
                            className="btn small"
                            disabled={locked}
                            onClick={() => {
                              clearSearch();
                              setQuestion(part.text.slice(0, 400));
                            }}
                          >
                            Use as question
                          </button>
                        )}
                      </div>
                    </article>
                  ))}
                  <label>
                    Source title
                    <input
                      maxLength={100}
                      value={title}
                      disabled={locked}
                      onChange={(e) => setTitle(e.target.value)}
                    />
                  </label>
                  <div className="btn-row">
                    <button
                      className="btn primary"
                      disabled={locked || !selected.length || !title.trim()}
                      onClick={save}
                    >
                      Save selected ({selected.length})
                    </button>
                    <button className="btn" disabled={locked} onClick={() => choose()}>
                      Discard preview
                    </button>
                  </div>
                </div>
              )}
            </div>
          </section>
          <section className="panel">
            <div className="panel-head">
              <h2>Compare evidence</h2>
            </div>
            <div className="panel-body">
              <label>
                Question or keywords
                <input
                  value={question}
                  disabled={locked}
                  maxLength={400}
                  placeholder="What is the release date?"
                  onChange={(e) => {
                    setQuestion(e.target.value);
                    clearSearch();
                  }}
                />
              </label>
              <label className="ml-line">
                <input
                  type="checkbox"
                  disabled={locked}
                  checked={brain}
                  onChange={(e) => {
                    setBrain(e.target.checked);
                    clearSearch();
                  }}
                />{' '}
                Also send this question to DnyanBrain for project citations
              </label>
              <button className="btn" disabled={locked || !question.trim()} onClick={search}>
                <Search size={15} /> Search and compare
              </button>
              {results && (
                <>
                  {!results.hits.length && <p>No matching evidence. Try a specific term from your sources.</p>}
                  {results.comparisons.map((field) => (
                    <div className="ml-fact" key={field.field}>
                      <strong>
                        {field.field} · {field.different ? 'Values differ' : 'Values match'}
                      </strong>
                      {Object.entries(field.values).map(([n, v]) => (
                        <div key={n}>
                          [{n}] {v.join(' · ')}
                        </div>
                      ))}
                    </div>
                  ))}
                  {results.hits.map((hit, i) => (
                    <article key={hit.source}>
                      <strong>
                        [{i + 1}] {hit.title}
                      </strong>{' '}
                      · {hit.kind} · {hit.location}
                      <pre>{hit.text}</pre>
                      <ReadAloud text={hit.text} />
                    </article>
                  ))}
                  {results.target && (
                    <div className="ml-fact">
                      <p>
                        Send your question and the numbered media excerpts above to {results.target} for a draft
                        answer. Review sensitive content first.
                      </p>
                      <button disabled={locked} className="btn" onClick={ask}>
                        Send excerpts to helper
                      </button>
                    </div>
                  )}
                  {answer && (
                    <article>
                      <strong>AI draft · Check against the sources</strong>
                      <p>{answer.answer}</p>
                      <p>Sources {answer.references.map((n) => '[' + n + ']').join(' ')}</p>
                      <ReadAloud text={answer.answer} />
                    </article>
                  )}
                </>
              )}
            </div>
          </section>
        </div>
        <section className="panel">
          <div className="panel-head">
            <h2>Saved sources</h2>
            <small>
              {sources.length} / {config.limit}
            </small>
          </div>
          <div className="panel-body">
            <button
              className="btn small"
              disabled={locked}
              onClick={() => {
                clearSearch();
                setOpen(undefined);
                void refresh();
              }}
            >
              Refresh library
            </button>
            {!sources.length && !busy && <p>No saved excerpts in this project.</p>}
            {sources.map((item) => (
              <article key={item.id}>
                <strong>{item.title}</strong>
                <p className="small muted">
                  {item.kind} · {item.count} excerpts · {new Date(item.created).toLocaleString()}
                </p>
                <div className="btn-row">
                  <button
                    className="btn small"
                    disabled={locked}
                    onClick={() =>
                      open?.id === item.id
                        ? setOpen(undefined)
                        : void job('Opening source', async () => setOpen(await post('open', { id: item.id })))
                    }
                  >
                    {open?.id === item.id ? 'Close' : 'Open'}
                  </button>
                  <button className="btn small danger" disabled={locked} onClick={() => setRemove(item.id)}>
                    Remove
                  </button>
                </div>
                {remove === item.id && (
                  <div className="ml-fact">
                    <p>Remove these excerpts from this project?</p>
                    <div className="btn-row">
                      <button className="btn small danger" disabled={locked} onClick={() => forget(item.id)}>
                        Confirm removal
                      </button>
                      <button className="btn small" disabled={locked} onClick={() => setRemove('')}>
                        Keep
                      </button>
                    </div>
                  </div>
                )}
                {open?.id === item.id &&
                  open.parts.map((part, i) => (
                    <div key={i}>
                      <p>{part.location}</p>
                      <pre>{part.text}</pre>
                      <ReadAloud text={part.text} />
                    </div>
                  ))}
              </article>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}

export default function Media() {
  const [config, setConfig] = useState<Config>();
  const [project, setProject] = useState('');
  const [error, setError] = useState('');
  async function load() {
    setError('');
    try {
      setConfig(await api<Config>('/api/media', { method: 'POST', body: { action: 'list' } }));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  if (!config)
    return (
      <div role="status">
        {error || 'Loading media tools…'}
        {error && (
          <button className="btn" onClick={load}>
            Retry
          </button>
        )}
      </div>
    );
  return (
    <div className="media-library">
      <section className="panel panel-body ml-line">
        <label>
          Project
          <select value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">Choose a project</option>
            {config.projects.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
        <span>Image text · {config.ocr ? 'Tesseract' : 'Unavailable'}</span>
        <span>Voice · {config.speech ? 'Local transcriber' : 'Unavailable'}</span>
        <a href="#engines">AI Engines</a>
      </section>
      {project ? (
        <Workspace key={project} project={project} config={config} />
      ) : (
        <p>Select a project to analyze a file or search saved excerpts.</p>
      )}
    </div>
  );
}
