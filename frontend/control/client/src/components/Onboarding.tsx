import { useEffect } from "react";
import { X } from "lucide-react";
import { Button } from "@ui-sdk/react/button";
import { useControl } from "../ControlContext";
import { buildOnboardingSteps, type OnboardingAction, type OnboardingStepState } from "../services/onboarding";

function stateLabel(state: OnboardingStepState, optional: boolean): string {
  switch (state) {
    case "ready":
      return "Ready";
    case "action":
      return "Action needed";
    case "pending":
      return "In progress";
    default:
      return optional ? "Optional" : "Unavailable";
  }
}

export function Onboarding({ inOverlay = false }: { inOverlay?: boolean }) {
  const store = useControl();
  const visible = store.onboardingVisible;

  useEffect(() => {
    if (!visible) return;
    if (!store.health && !store.healthBusy && !store.healthError) {
      void store.checkHealth();
    }
    if (store.isPrimarySession && store.sessions.length === 0 && !store.sessionsBusy) {
      void store.loadSessions();
    }
  }, [visible, store]);

  if (!visible) return null;

  const steps = buildOnboardingSteps({
    session: store.sessionInfo,
    state: store.state,
    playback: store.playbackState,
    lifecycleState: store.lifecycleState,
    lifecycleError: store.state?.lifecycle?.error,
    loginRequired: store.loginRequired,
    health: store.health,
    healthBusy: store.healthBusy,
    healthError: store.healthError,
    playingLocally: store.playingLocally,
    audioStateText: store.audioStateText,
    activeTransportLabel: store.activeTransportLabel,
    desktopBlocked: store.desktopLifecycleBlocked(),
    pairedSession: store.pairedSession,
  });

  const runAction = (action: OnboardingAction) => {
    switch (action) {
      case "start-spotify":
        void store.startSpotify();
        break;
      case "refresh-login":
        store.retryLoginQR();
        break;
      case "open-desktop":
        store.openDesktop();
        break;
      case "open-pairing":
        store.openPairing();
        break;
      case "play-here":
        void store.togglePlay();
        break;
      case "check-health":
        void store.checkHealth();
        break;
      case "refresh-state":
        void store.pollState();
        break;
    }
  };

  const actionDisabled = (action: OnboardingAction | undefined): boolean => {
    if (!action) return true;
    if (action === "start-spotify") return store.lifecycleBusy || store.pending;
    if (action === "play-here") return store.pending || store.transportDisabled;
    if (action === "check-health") return store.healthBusy;
    return false;
  };

  return (
    <section
      id="onboarding"
      className={`onboarding${inOverlay ? " onboarding-overlay" : ""}`}
      aria-labelledby="onboarding-title"
    >
      <div className="onboarding-head">
        <div>
          <p className="onboarding-kicker">Setup</p>
          <h2 id="onboarding-title">Finish setting up Remote Audio</h2>
        </div>
        <Button
          type="button"
          id="onboarding-dismiss"
          className="icon-button onboarding-dismiss"
          aria-label="Dismiss setup"
          title="Dismiss setup"
          onClick={() => store.dismissOnboarding()}
        >
          <X aria-hidden="true" size={18} />
        </Button>
      </div>
      <p className="onboarding-intro">
        These checks use live server and browser state. Optional steps are labelled.
      </p>
      <ul className="onboarding-steps">
        {steps.map((step, index) => (
          <li
            key={step.id}
            id={`onboarding-${step.id}`}
            className={`onboarding-step ${step.state}`}
            data-state={step.state}
            aria-labelledby={`onboarding-${step.id}-title`}
          >
            <span className="onboarding-step-index" aria-hidden="true">
              {index + 1}
            </span>
            <div className="onboarding-step-body">
              <div className="onboarding-step-head">
                <h3 id={`onboarding-${step.id}-title`}>
                  {step.title}
                  {step.optional ? <span className="onboarding-optional">Optional</span> : null}
                </h3>
                <span className={`onboarding-badge ${step.state}`}>
                  {stateLabel(step.state, step.optional)}
                </span>
              </div>
              <p className="onboarding-status">{step.status}</p>
              <p className="onboarding-detail">{step.detail}</p>
            </div>
            {step.action && step.actionLabel ? (
              <Button
                type="button"
                id={`onboarding-${step.id}-action`}
                className="onboarding-action"
                disabled={actionDisabled(step.action)}
                onClick={() => runAction(step.action!)}
              >
                {step.actionLabel}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <p id="onboarding-readiness" className="visually-hidden" role="status" aria-live="polite">
        {steps.map((step) => `${step.title}: ${step.status}`).join(". ")}
      </p>
    </section>
  );
}
