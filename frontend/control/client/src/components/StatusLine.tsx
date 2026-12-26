import type { StatusState } from "../types";

interface StatusLineProps {
  id: string;
  status: StatusState | null;
}

export function StatusLine({ id, status }: StatusLineProps) {
  const visible = Boolean(status && status.text);
  return (
    <div
      id={id}
      className={`status-line ${status && status.tone ? status.tone : ""}`.trim()}
      hidden={!visible}
    >
      {visible && status ? (
        <>
          <span>{status.text}</span>
          {(status.actions || []).map((action) => (
            <button
              key={action.label}
              type="button"
              className="link-button"
              disabled={Boolean(action.disabled)}
              onClick={(event) => {
                event.stopPropagation();
                if (action.disabled) return;
                action.run();
              }}
            >
              {action.label}
            </button>
          ))}
        </>
      ) : null}
    </div>
  );
}
