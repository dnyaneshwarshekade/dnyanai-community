'use client';

import { useState } from 'react';
import { ChartNoAxesCombined } from 'lucide-react';

type Estimate = {
  samples: number;
  hits: number;
  recent: number;
  probability: number;
  reference: number;
  checks: Record<string, number>;
  expires: number;
};

type Prediction = Estimate & {
  id: string;
  at: number;
  status: string;
  actual: boolean | null;
  training: string[];
};

export type Forecast = {
  enabled: boolean;
  actor?: string;
  since?: number;
  minimum: number;
  recentSize: number;
  next?: Estimate;
  rows?: Prediction[];
  metrics?: { scored: number; pending: number; excluded: number; probability?: number; reference?: number };
};
export type ForecastAction = 'startForecasts' | 'stopForecasts';

const percent = (value: number) => Math.round(value * 100) + '%';
const short = (id: string) => id.slice(0, 7);
const date = (at: number) => new Date(at).toLocaleString();
const result = (row: Prediction) =>
  row.actual === null
    ? ['failed', 'cancelled'].includes(row.status)
      ? 'Excluded · ' + row.status
      : 'Pending'
    : row.actual
      ? 'Finding confirmed'
      : 'No findings';

function AccuracyWarning({ data }: { data: Forecast }) {
  const metrics = data.metrics;
  if (
    metrics?.probability === undefined ||
    metrics.reference === undefined ||
    Number(metrics.probability.toFixed(3)) <= Number(metrics.reference.toFixed(3))
  )
    return null;
  return (
    <p className="eng-warning">
      Equal weighting had lower error across {metrics.scored} scored{' '}
      {metrics.scored === 1 ? 'inspection' : 'inspections'}. Review the evidence before relying on recent results.
    </p>
  );
}

export function ForecastNotice({ forecast, id }: { forecast: Forecast; id?: string }) {
  const frozen = id ? forecast.rows?.find((row) => row.id === id) : undefined;
  const value = id ? frozen : forecast.next;
  if (!value) return null;
  return (
    <aside className="eng-lesson small" aria-label={id ? 'Plan forecast' : 'Next inspection forecast'}>
      <strong>
        {id ? 'Forecast at planning' : 'Next full inspection'} · {percent(value.probability)} estimated chance of a
        finding
      </strong>
      <p>
        {value.hits} of {value.samples} reviewed inspections had findings. Small, selected samples can mislead.
        {frozen && (
          <>
            {' '}
            <b>{result(frozen)}</b>
          </>
        )}
      </p>
      <AccuracyWarning data={forecast} />
      {frozen && (
        <details>
          <summary>Evidence at planning</summary>
          <p>
            Equal weighting · {percent(frozen.reference)}. Reviewed inspection IDs, oldest first ·{' '}
            {frozen.training.map(short).join(', ')}.
          </p>
          <p>Expires {date(frozen.expires)}. Only a fully verified result counts toward accuracy.</p>
        </details>
      )}
    </aside>
  );
}

function Rate({ label, hits, total }: { label: string; hits: number; total: number }) {
  return (
    <div className="eng-rate">
      <span>{label}</span>
      <span className="eng-rate-track" aria-hidden="true">
        <span style={{ width: percent(hits / total) }} />
      </span>
      <strong>
        {hits} / {total}
      </strong>
    </div>
  );
}

function Performance({ data }: { data: Forecast }) {
  const { metrics, rows } = data;
  if (!metrics || !rows) return null;
  return (
    <>
      <p>
        <b>Forecast accuracy</b> · {metrics.scored} scored · {metrics.pending} pending · {metrics.excluded}{' '}
        excluded
      </p>
      {metrics.probability !== undefined && metrics.reference !== undefined ? (
        <>
          <dl className="eng-score">
            <div>
              <dt>Recent emphasis</dt>
              <dd>{metrics.probability.toFixed(3)}</dd>
            </div>
            <div>
              <dt>Equal weighting</dt>
              <dd>{metrics.reference.toFixed(3)}</dd>
            </div>
          </dl>
          <AccuracyWarning data={data} />
          <small>
            Brier score measures average squared error from 0 to 1. Lower is better. Only verified results with
            retained evidence count.
          </small>
        </>
      ) : (
        <p className="muted">Scores appear after a new full inspection verifies. Existing plans are excluded.</p>
      )}
      {!!rows.length && (
        <details>
          <summary>Compare forecasts with results ({rows.length})</summary>
          <div className="eng-scroll">
            {rows.map((row) => (
              <div className="eng-row" key={row.id}>
                <div>
                  <strong>
                    {short(row.id)} · {result(row)}
                  </strong>
                  <br />
                  <small>Planned {date(row.at)}</small>
                </div>
                <div>
                  {percent(row.probability)} forecast · {percent(row.reference)} equal weight
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </>
  );
}

type Props = {
  data: Forecast;
  names: Record<string, string>;
  samples: number;
  available: boolean;
  paused: boolean;
  locked: boolean;
  send: (action: ForecastAction) => void;
};

export default function ForecastControls({ data, names, samples, available, paused, locked, send }: Props) {
  const [confirm, setConfirm] = useState(false);
  const { next, minimum, recentSize } = data;
  return (
    <section className="eng-forecast" aria-label="Inspection forecasts">
      <div className="eng-line">
        <ChartNoAxesCombined size={17} aria-hidden />
        <strong>Inspection forecasts</strong>
        <span className="eng-status">
          {!data.enabled ? 'Off' : !available ? 'Unavailable' : paused ? 'Paused' : 'On'}
        </span>
      </div>
      {!data.enabled ? (
        <>
          <p>
            Estimate whether a new full inspection will report at least one finding. Only verified results are
            scored. Forecasting never starts or approves a run.
          </p>
          {samples < minimum && (
            <p className="muted">
              Retain {minimum - samples} more verified {minimum - samples === 1 ? 'outcome' : 'outcomes'} to reach{' '}
              {minimum}. Include clear results too.
            </p>
          )}
          <button
            className="btn small"
            disabled={locked || paused || !available || samples < minimum}
            onClick={() => send('startForecasts')}
          >
            Enable forecasts
          </button>
        </>
      ) : (
        <>
          {data.since && (
            <p className="muted">
              Enabled by {data.actor} · {date(data.since)}
            </p>
          )}
          {available && (
            <>
              {paused ? (
                <p>New plans will have no forecast while inspections are paused.</p>
              ) : (
                next && (
                  <>
                    <div className="eng-forecast-value">
                      <b>{percent(next.probability)}</b>
                      <span>Estimated chance of at least one finding on the next fully verified inspection</span>
                    </div>
                    <Rate label="Recent inspections" hits={next.recent} total={recentSize} />
                    <Rate
                      label="Earlier inspections"
                      hits={next.hits - next.recent}
                      total={next.samples - recentSize}
                    />
                    <p>
                      {next.hits} of {next.samples} reviewed inspections had findings. The sample is small and
                      selected by reviewers. This estimate cannot establish release readiness.
                    </p>
                    <details>
                      <summary>How the estimate works</summary>
                      <p>
                        The latest {recentSize} results by completion time count twice. Both estimates add one
                        clear result and one finding to avoid extremes. Equal weighting gives{' '}
                        {percent(next.reference)}.
                      </p>
                      <p>
                        Findings by check ·{' '}
                        {Object.entries(next.checks)
                          .map(([key, n]) => names[key] + ' × ' + n)
                          .join(', ') || 'None'}
                        . Each inspection counts once even if several checks flag issues.
                      </p>
                      <p>
                        See retained cases below for the evidence. The first case expires {date(next.expires)}.
                      </p>
                    </details>
                  </>
                )
              )}
              <Performance data={data} />
            </>
          )}
          {confirm ? (
            <div>
              <p>
                Remove this group’s forecasts and scores? Retained cases, warning rules and inspection plans stay
                in place.
              </p>
              <div className="btn-row">
                <button
                  className="btn small danger"
                  disabled={locked}
                  onClick={() => {
                    setConfirm(false);
                    send('stopForecasts');
                  }}
                >
                  Stop and clear forecasts
                </button>
                <button className="btn small" onClick={() => setConfirm(false)}>
                  Keep forecasts
                </button>
              </div>
            </div>
          ) : (
            <button className="btn small" disabled={locked} onClick={() => setConfirm(true)}>
              Stop forecasts
            </button>
          )}
        </>
      )}
    </section>
  );
}
