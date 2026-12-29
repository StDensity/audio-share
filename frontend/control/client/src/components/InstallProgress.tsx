import { useControl } from "../ControlContext";

export function InstallProgress() {
  const store = useControl();
  const info = store.installProgress;
  if (!info || !store.installProgressVisible) return null;
  return (
    <section
      id="install-progress"
      className={`install-progress${info.failed ? " failed" : ""}`.trim()}
      data-state={info.state}
      role="status"
      aria-live="polite"
    >
      <div className="install-progress-head">
        <span className="install-progress-dot" aria-hidden="true" />
        <div>
          <p className="install-progress-kicker">First-run setup</p>
          <p className="install-progress-status" id="install-progress-status">
            {info.label}
          </p>
        </div>
      </div>
      <p className="install-progress-detail" id="install-progress-detail">
        {info.detail}
      </p>
      <progress id="install-progress-bar" max={info.total} value={info.step} />
    </section>
  );
}
