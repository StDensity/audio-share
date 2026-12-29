(() => {
  "use strict";

  const panel = document.getElementById("install-progress");
  if (!panel) return;

  const statusEl = document.getElementById("install-progress-status");
  const detailEl = document.getElementById("install-progress-detail");
  const barEl = document.getElementById("install-progress-bar");
  const states = {
    preparing: {
      label: "Preparing first-run setup",
      detail: "Preparing the shared runtime and checking required components.",
      step: 1,
    },
    spotify: {
      label: "Starting Spotify",
      detail: "Launching Spotify Desktop inside the container.",
      step: 2,
    },
    spicetify: {
      label: "Installing Spicetify",
      detail: "Preparing the Spicetify theme and runtime.",
      step: 3,
    },
    marketplace: {
      label: "Installing Marketplace",
      detail: "Setting up the Spicetify Marketplace extension.",
      step: 4,
    },
    configuring: {
      label: "Finishing configuration",
      detail: "Waiting for Spotify and the control service to become ready.",
      step: 5,
    },
    ready: {
      label: "Ready",
      detail: "First-run setup is complete.",
      step: 6,
    },
    failed: {
      label: "Setup failed",
      detail: "First-run setup did not complete. Check the container logs, then restart the stack.",
      step: 0,
    },
  };
  const total = 6;
  const hiddenPollLimit = 15;
  let hiddenPolls = 0;
  let timer = null;

  function apply(state, known) {
    const info = known && typeof state === "string" ? states[state] : null;
    if (!info) {
      panel.hidden = true;
      panel.dataset.state = "";
      panel.dataset.active = "false";
      return false;
    }
    panel.hidden = false;
    panel.dataset.state = state;
    panel.dataset.active = state !== "ready" && state !== "failed" ? "true" : "false";
    if (statusEl) statusEl.textContent = info.label;
    if (detailEl) detailEl.textContent = info.detail;
    if (barEl) {
      barEl.max = total;
      barEl.value = info.step;
    }
    return state !== "ready" && state !== "failed";
  }

  function stop() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function schedule() {
    if (timer !== null) return;
    timer = setTimeout(async () => {
      timer = null;
      let keepGoing = false;
      try {
        const response = await fetch("/api/install-status", {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!response.ok) {
          stop();
          return;
        }
        const data = await response.json();
        keepGoing = apply(data && data.state, Boolean(data && data.known));
      } catch {
        stop();
        return;
      }
      if (keepGoing) {
        schedule();
      } else if (panel.hidden && hiddenPolls < hiddenPollLimit) {
        hiddenPolls += 1;
        schedule();
      }
    }, 2000);
  }

  const initialKnown = Boolean(panel.dataset.state) && !panel.hidden;
  if (initialKnown) {
    apply(panel.dataset.state, true);
    if (panel.dataset.active === "true") schedule();
  } else {
    schedule();
  }
})();
