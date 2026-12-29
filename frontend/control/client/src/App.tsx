import { useEffect } from "react";
import { ControlContext, useControl } from "./ControlContext";
import type { ControlStore } from "./store/ControlStore";
import { TopBar } from "./components/TopBar";
import { TabBar } from "./components/TabBar";
import { MiniPlayer } from "./components/MiniPlayer";
import { PullRefreshIndicator } from "./components/PullRefreshIndicator";
import { useMediaQuery } from "./hooks/useMediaQuery";
import { usePullToRefresh } from "./hooks/usePullToRefresh";
import { LoginOverlay, PlaylistDialog, TakeoverDialog, TrackSheetDialog } from "./components/Overlays";
import { PairingDialog } from "./components/PairingDialog";
import { UpdateDialog } from "./components/UpdateDialog";
import { InstallProgress } from "./components/InstallProgress";
import { HomeView } from "./views/HomeView";
import { SearchView } from "./views/SearchView";
import { LibraryView } from "./views/LibraryView";
import { QueueView } from "./views/QueueView";
import { SettingsView } from "./views/SettingsView";
import { PlayerView } from "./views/PlayerView";
import { LyricsOverlay } from "./components/LyricsOverlay";
import { DetailOverlay } from "./components/DetailOverlay";
import { ArtworkTheme } from "./components/ArtworkTheme";

interface AppProps {
  store: ControlStore;
  autoStart?: boolean;
}

export function App({ store, autoStart = true }: AppProps) {
  return (
    <ControlContext.Provider value={store}>
      <AppShell autoStart={autoStart} />
    </ControlContext.Provider>
  );
}

function AppShell({ autoStart }: { autoStart: boolean }) {
  const store = useControl();
  const loginRequired = store.loginRequired;
  const desktop = useMediaQuery("(min-width: 851px)");
  const expanded = store.activeView === "player";
  const lyricsOpen = store.lyricsOpen;
  const detailOpen = store.detailOpen;
  useEffect(() => {
    if (desktop && expanded) {
      store.closePlayer();
      document.getElementById("playpause")?.focus();
    }
  }, [desktop, expanded, store]);

  useEffect(() => {
    if (!autoStart) return;
    store.init();
    return () => store.dispose();
  }, [autoStart, store]);

  useEffect(() => {
    const nodes = [
      document.querySelector(".topbar"),
      document.getElementById("views"),
      document.querySelector(".tabbar"),
      document.getElementById("mini-player"),
      document.getElementById("view-queue"),
      document.querySelector(".queue-backdrop"),
      document.getElementById("banner"),
      document.getElementById("live-status"),
      document.getElementById("listener-notice"),
      document.getElementById("transport-notice"),
      document.getElementById("playlist-dialog"),
      document.getElementById("playlist-overlay"),
      document.getElementById("track-sheet"),
    ];
    for (const node of nodes) {
      if (!node) continue;
      if (loginRequired || lyricsOpen || detailOpen || (expanded && !desktop)) node.setAttribute("inert", "");
      else node.removeAttribute("inert");
    }
    document
      .getElementById("view-player")
      ?.toggleAttribute("inert", loginRequired || lyricsOpen || detailOpen);
  }, [loginRequired, expanded, desktop, lyricsOpen, detailOpen]);

  const notice = store.listenerNotice;
  const transportNotice = store.transportNotice;
  const pageRefreshActive =
    !loginRequired &&
    !detailOpen &&
    (store.activeView === "home" || store.activeView === "search" || store.activeView === "library");
  const pull = usePullToRefresh(store, "views", "page", pageRefreshActive);

  return (
    <main className="app-shell min-h-svh" id="app">
      <ArtworkTheme />
      <TopBar />
      {pageRefreshActive ? (
        <PullRefreshIndicator id="pull-refresh" distance={pull.distance} refreshing={store.pullRefreshing} />
      ) : null}
      <button
        type="button"
        id="refresh-current"
        className="visually-hidden"
        onClick={() => void store.refreshCurrent()}
      >
        Refresh current view
      </button>

      <div id="banner" className={`message ${store.banner ? store.banner.kind : ""}`.trim()} role="status" aria-live="polite" hidden={!store.banner}>
        {store.banner ? store.banner.text : ""}
      </div>

      <p id="live-status" className="live-status" role="status" aria-live="polite" hidden={!store.liveStatusVisible}>
        Live updates reconnecting&hellip;
      </p>

      <div
        id="listener-notice"
        className={`message listener-notice ${notice ? notice.tone : "info"}`.trim()}
        role="status"
        aria-live="polite"
        hidden={!notice}
      >
        <span id="listener-notice-text">{notice ? notice.text : ""}</span>
        <button
          id="listener-notice-action"
          className="link-button"
          type="button"
          hidden={!notice || !notice.actionLabel || !notice.action}
          onClick={() => store.triggerNoticeAction()}
        >
          {notice ? notice.actionLabel : ""}
        </button>
      </div>

      <div
        id="transport-notice"
        className={`message transport-notice ${transportNotice ? transportNotice.tone : "info"}`.trim()}
        role="status"
        aria-live="polite"
        hidden={!transportNotice}
      >
        <span id="transport-notice-text">{transportNotice ? transportNotice.text : ""}</span>
        <button
          id="transport-notice-action"
          className="link-button"
          type="button"
          hidden={!transportNotice || !transportNotice.actionLabel || !transportNotice.action}
          onClick={() => store.triggerTransportAction()}
        >
          {transportNotice ? transportNotice.actionLabel : ""}
        </button>
      </div>

      <InstallProgress />

      <div className="workspace">
        <TabBar />
        <div className="content-column min-w-0">
          <div className="views" id="views">
            <h1 id="view-title" hidden={["home", "search", "player", "queue"].includes(store.activeView)}>{store.viewTitle}</h1>
            <HomeView />
            <SearchView />
            <LibraryView />
            <SettingsView />
          </div>
        </div>
        <PlayerView />
      </div>

      <MiniPlayer />

      <QueueView />
      <TakeoverDialog />
      <TrackSheetDialog />
      <PlaylistDialog />
      <DetailOverlay />
      {lyricsOpen ? <LyricsOverlay /> : null}
      <PairingDialog />
      <UpdateDialog />
      <LoginOverlay />

      <audio
        id="audio"
        preload="none"
        playsInline
        ref={(node) => {
          if (node) store.attachAudio(node);
        }}
      />
    </main>
  );
}
