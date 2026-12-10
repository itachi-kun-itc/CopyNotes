import { useEffect, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { TabBar } from "glisse";

const items = [
  {
    value: "device",
    label: "端末",
    icon: glyph("M7 3h10a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm4 15h2"),
  },
  {
    value: "shared",
    label: "共有",
    icon: glyph("M15 8a3 3 0 1 0-6 0 3 3 0 0 0 6 0zM4 20v-1a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v1M18 4l3 3-3 3"),
  },
  {
    value: "group",
    label: "グループ",
    icon: glyph("M16 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m7-10a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm6-7.8a4 4 0 0 1 0 7.6M17 15h1a4 4 0 0 1 4 4v2"),
  },
];

function glyph(d) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function WorkspaceTabBar({ value, busy, onValueChange }) {
  const [preference, setPreference] = useState(() => globalThis.CopyNotesTheme?.get() || "light");
  const [tabWidth, setTabWidth] = useState(0);
  const theme = preference === "system" ? document.documentElement.dataset.theme : preference;
  const dark = theme === "dark" || theme === "navy";

  useEffect(() => globalThis.CopyNotesTheme?.subscribe(setPreference), []);
  useLayoutEffect(() => {
    document.querySelectorAll("#workspaceTabs .lg-tab").forEach((tab, index) => {
      tab.id = `${items[index].value}Tab`;
      tab.setAttribute("aria-controls", "notesPanel");
      const unavailable = busy && index > 0;
      tab.disabled = unavailable;
      if (unavailable) tab.setAttribute("aria-disabled", "true");
      else tab.removeAttribute("aria-disabled");
    });
  }, [busy, value]);
  useLayoutEffect(() => {
    const bar = document.getElementById("workspaceTabBar");
    if (!bar) return;
    const fitTabs = () => {
      const style = getComputedStyle(bar);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const width = (bar.clientWidth - padding) / items.length;
      if (width > 0) setTabWidth(current => Math.abs(current - width) < 0.1 ? current : width);
    };
    fitTabs();
    const observer = new ResizeObserver(fitTabs);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  return (
    <TabBar
      id="workspaceTabBar"
      className="workspace-tab-bar"
      aria-label="メモの保存先"
      data-theme={dark ? "dark" : "light"}
      style={{ "--lg-tab-width": tabWidth ? `${tabWidth}px` : undefined }}
      items={items}
      value={value}
      onValueChange={next => {
        if (!busy || next === "device") onValueChange(next);
      }}
    />
  );
}

globalThis.CopyNotesTabBar = Object.freeze({
  mount(element, { value, busy, onValueChange }) {
    const root = createRoot(element);
    let current = { value, busy, onValueChange };
    root.render(<WorkspaceTabBar {...current} />);
    return Object.freeze({
      update(nextValue, nextBusy) {
        current = { ...current, value: nextValue, busy: nextBusy };
        root.render(<WorkspaceTabBar {...current} />);
      },
    });
  },
});
