import { useEffect, useState, useSyncExternalStore } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { readRailScreenReport } from "@/hooks/useSectionRailMode";
import {
  formatRailScreenReport,
  getSectionRailState,
  setSectionRailSetting,
  setSectionRailSettingsOpen,
  subscribeSectionRail,
  type SectionRailSetting,
} from "@/lib/section-rail";

const MODES: { value: SectionRailSetting; label: string; hint: string }[] = [
  { value: "auto", label: "Automatic", hint: "On a screen with a status column at the side (a folding phone, closed and open, or a phone turned sideways), a phone screen wider than usual, or a folding screen." },
  { value: "on", label: "On", hint: "Always on the right on this device, below 1024 px wide." },
  { value: "off", label: "Off", hint: "The bar at the bottom." },
];

/**
 * STUDIO-0115: "Section rail on the right" (Automatic / On / Off), remembered on this device. The sections
 * the rail shows are the pinned pages, chosen in its More menu as on the desktop.
 */
/** The screen as the browser reports it, refreshed while the setting is open, so one capture gives the real sizes. */
function ScreenReportLine() {
  const [line, setLine] = useState("");
  useEffect(() => {
    const refresh = () => setLine(formatRailScreenReport(
      readRailScreenReport(document.documentElement.dataset.sectionRail === "true"),
    ));
    refresh();
    window.addEventListener("resize", refresh);
    window.visualViewport?.addEventListener("resize", refresh);
    window.visualViewport?.addEventListener("scroll", refresh);
    return () => {
      window.removeEventListener("resize", refresh);
      window.visualViewport?.removeEventListener("resize", refresh);
      window.visualViewport?.removeEventListener("scroll", refresh);
    };
  }, []);
  return (
    <p className="select-text break-words font-mono text-[11px] leading-snug text-muted-foreground" data-testid="section-rail-screen-report">
      {line}
    </p>
  );
}

export function SectionRailSettings() {
  const { setting, settingsOpen } = useSyncExternalStore(subscribeSectionRail, getSectionRailState, getSectionRailState);
  return (
    <Dialog open={settingsOpen} onOpenChange={setSectionRailSettingsOpen}>
      <DialogContent className="section-rail-editor gap-3">
        <DialogHeader>
          <DialogTitle>Section rail</DialogTitle>
          <DialogDescription>Remembered on this device. Pin pages from More to add them to the rail; hold a section, then drag it to change the order.</DialogDescription>
        </DialogHeader>
        <fieldset className="grid gap-1">
          <legend className="mb-1 text-sm font-medium">Section rail on the right</legend>
          {MODES.map(mode => (
            <label key={mode.value} className="section-rail-editor-row flex items-start gap-3 rounded-md px-2 py-2 hover:bg-accent">
              <input
                type="radio"
                name="section-rail-mode"
                value={mode.value}
                checked={setting === mode.value}
                onChange={() => setSectionRailSetting(mode.value)}
                className="mt-1 size-4 shrink-0 accent-current"
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium">{mode.label}</span>
                <span className="block text-xs text-muted-foreground">{mode.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {settingsOpen && <ScreenReportLine />}
      </DialogContent>
    </Dialog>
  );
}
