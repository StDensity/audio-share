import { Speaker, ChevronDown, LogOut, Settings } from "lucide-react";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIcon,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { useControl } from "../ControlContext";

export function TopBar() {
  const store = useControl();

  return (
    <header className="topbar">
      <Menu
        open={store.menuOpen}
        onOpenChange={(open) => store.setMenuOpen(open)}
      >
        <MenuTrigger
          id="menu"
          className="icon-button menu-trigger"
          aria-label="More options"
          title="More options"
        >
          <Speaker aria-hidden="true" size={20} /> Spotify <ChevronDown aria-hidden="true" size={18} />
        </MenuTrigger>
        <MenuContent id="menu-panel" className="menu-panel" side="bottom" align="end" sideOffset={8}>
          <p className="menu-title">Remote Audio</p>
          <MenuItem
            id="menu-settings"
            value="settings"
            onSelect={() => store.showView("settings")}
          >
            <MenuItemIcon>
              <Settings aria-hidden="true" size={16} />
            </MenuItemIcon>
            Settings
            {store.updateAvailable ? (
              <span
                id="menu-settings-dot"
                className="update-dot"
                role="status"
                aria-label="Update available"
                title="Update available"
              />
            ) : null}
          </MenuItem>
          <MenuItem
            id="menu-signout"
            value="signout"
            onSelect={() => void store.signOut()}
          >
            <MenuItemIcon>
              <LogOut aria-hidden="true" size={16} />
            </MenuItemIcon>
            Sign out
          </MenuItem>
          <p id="menu-version" className="menu-version">
            {store.menuVersion}
          </p>
        </MenuContent>
      </Menu>

      <div className="brand" aria-label="Remote Audio">
        <i className="logo" aria-hidden="true" />
        <span className="brand-name">Remote Audio</span>
      </div>

    </header>
  );
}
