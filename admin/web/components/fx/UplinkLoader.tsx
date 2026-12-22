// First-load screen while the session is checked. CSS only, so it shows before any script runs.
import Avatar3D from '../Avatar3D';

export default function UplinkLoader() {
  return (
    <div className="fx-uplink" role="status">
      <div className="fx-up-core">
        <span className="fx-up-ring" />
        <span className="fx-up-ring inner" />
        <Avatar3D size={56} />
      </div>
      <p>Establishing uplink…</p>
      <div className="fx-up-ticks" aria-hidden="true">{Array.from({ length: 16 }, (_, i) => <i key={i} style={{ animationDelay: `${i * 75}ms` }} />)}</div>
    </div>
  );
}
