import { useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, type LucideIcon } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import {
  getSectionRailState,
  setSectionRailItems,
  setSectionRailSetting,
  subscribeSectionRail,
  type SectionRailSetting,
} from "@/lib/section-rail";

interface Section {
  key: string;
  label: string;
  icon: LucideIcon;
}

const MODES: { value: SectionRailSetting; label: string; hint: string }[] = [
  { value: "auto", label: "Automatic", hint: "On a phone screen wider than usual, a folding screen, or a phone turned sideways." },
  { value: "on", label: "On", hint: "Always on the right on this device's phone layout." },
  { value: "off", label: "Off", hint: "The bar at the bottom." },
];

/**
 * STUDIO-0115: "Section rail on the right" (Automatic / On / Off) and the sections it shows, in order.
 * Both are remembered on this device. The list offers the original sections, the left menu's other pages
 * and the pages plugins add.
 */
export function SectionRailSettings({
  open,
  onOpenChange,
  candidates,
  defaults,
  selected,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: readonly Section[];
  defaults: readonly Section[];
  selected: readonly Section[];
}) {
  const { setting, items: stored } = useSyncExternalStore(subscribeSectionRail, getSectionRailState, getSectionRailState);
  const selectedKeys = selected.map(item => item.key);
  const others = candidates.filter(item => !selectedKeys.includes(item.key));
  const save = (keys: string[]) => setSectionRailItems(keys);
  const toggle = (key: string, on: boolean) => save(on ? [...selectedKeys, key] : selectedKeys.filter(item => item !== key));
  const move = (index: number, delta: number) => {
    const next = [...selectedKeys];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target]!, next[index]!];
    save(next);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="section-rail-editor gap-3">
        <DialogHeader>
          <DialogTitle>Section rail</DialogTitle>
          <DialogDescription>Remembered on this device.</DialogDescription>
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
        <div className="grid min-h-0 gap-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">Sections</span>
            {stored !== null ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => setSectionRailItems(null)}>
                Original sections
              </Button>
            ) : null}
          </div>
          <ul className="section-rail-editor-list grid gap-0.5" aria-label="Sections">
            {selected.map((item, index) => {
              const Icon = item.icon;
              return (
                <li key={item.key} className="section-rail-editor-row flex items-center gap-2 rounded-md px-2">
                  <Checkbox
                    checked
                    aria-label={`Show ${item.label}`}
                    onCheckedChange={checked => toggle(item.key, checked === true)}
                    disabled={selected.length <= 1}
                  />
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-sm">{item.label}</span>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move ${item.label} up`} disabled={index === 0} onClick={() => move(index, -1)}>
                    <ArrowUp aria-hidden />
                  </Button>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move ${item.label} down`} disabled={index === selected.length - 1} onClick={() => move(index, 1)}>
                    <ArrowDown aria-hidden />
                  </Button>
                </li>
              );
            })}
            {others.map(item => {
              const Icon = item.icon;
              return (
                <li key={item.key} className="section-rail-editor-row flex items-center gap-2 rounded-md px-2">
                  <Checkbox
                    checked={false}
                    aria-label={`Show ${item.label}`}
                    onCheckedChange={checked => toggle(item.key, checked === true)}
                  />
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{item.label}</span>
                </li>
              );
            })}
          </ul>
          {defaults.length > 0 && stored === null ? (
            <p className="text-xs text-muted-foreground">Showing the original sections.</p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
