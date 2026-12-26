import { Home, Library, Search } from "lucide-react";
import { Tabs, TabsList, TabsTab, TabsTabIcon } from "@ui-sdk/react/tabs";
import type { ComponentType } from "react";
import { useControl } from "../ControlContext";

import type { ViewName } from "../types";

const NAV_ITEMS: Array<{ value: "home" | "search" | "library"; label: string; icon: ComponentType<{ "aria-hidden"?: boolean | "true" | "false"; size?: number }> }> = [
  { value: "home", label: "Home", icon: Home },
  { value: "search", label: "Search", icon: Search },
  { value: "library", label: "Library", icon: Library },
];

export function TabBar() {
  const store = useControl();

  const active = NAV_ITEMS.some(item => item.value === store.contentView)
    ? store.contentView
    : null;

  return (
    <Tabs
      value={active as "home" | "search" | "library" | null}
      onValueChange={(value) => {
        if (value) store.showView(value as ViewName);
      }}
      orientation="horizontal"
      className="primary-tabs"
    >
      <TabsList aria-label="Primary navigation" className="tabbar">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const selected = active === item.value;
          return (
            <TabsTab
              key={item.value}
              value={item.value}
              className={`tab ${selected ? "active" : ""}`.trim()}
              data-tab={item.value}
              aria-current={selected ? "page" : "false"}
            >
              <TabsTabIcon>
                <Icon aria-hidden="true" size={21} />
              </TabsTabIcon>
              <span>{item.label}</span>
            </TabsTab>
          );
        })}
      </TabsList>
    </Tabs>
  );
}
