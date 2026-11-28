/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
 * Customized TimeAgo support
 * TODO: internationalize this formatter.
 */

import { Popover, Radio } from "antd";
import React, {
  CSSProperties as CSS,
  useEffect,
  useReducer,
  useRef,
  useSyncExternalStore,
} from "react";
import { is_date, is_different as misc_is_different } from "@cocalc/util/misc";
import useAppContext from "@cocalc/frontend/app/use-context";

function timeago_formatter(value, unit, suffix, _date) {
  if (value === 0) {
    return "now";
  }
  if (unit === "second") {
    return `less than a minute ${suffix}`;
  }
  if (value !== 1) {
    unit += "s";
  }
  return `${value} ${unit} ${suffix}`;
}

// This is just used for updates, so is_different if there
// is a *chance* they are different
export function is_different_date(
  date0: string | Date | number | undefined | null,
  date1: string | Date | number | undefined | null,
): boolean {
  const t0 = typeof date0;
  const t1 = typeof date1;
  if (t0 !== t1) {
    return true;
  }
  if (
    date0 == null ||
    date1 == null ||
    typeof date0 != "object" ||
    typeof date1 != "object"
  ) {
    return date0 !== date1;
  }
  return date0.valueOf() - date1.valueOf() != 0;
}

interface TimeAgoElementProps {
  accessibleLabel?: string;
  placement?;
  tip?: string | React.JSX.Element; // optional body of the tip popover with title the original time.
  live?: boolean; // whether or not to auto-update
  date;
  time_ago_absolute?: boolean;
  style?: CSS;
  click_to_toggle?: boolean;
}

export const TimeAgoElement: React.FC<TimeAgoElementProps> = ({
  accessibleLabel,
  placement,
  tip,
  live,
  time_ago_absolute,
  date,
  style,
  click_to_toggle,
}) => {
  const isLive = live ?? true;
  // Opt-in semantics for standalone dates; legacy uses may be inside buttons.
  const interactiveProps =
    accessibleLabel && click_to_toggle
      ? {
          role: "button",
          tabIndex: 0,
          "aria-label": accessibleLabel,
          onKeyDown: (event: React.KeyboardEvent<HTMLSpanElement>) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.currentTarget.click();
            }
          },
        }
      : {};

  if (placement == null) {
    placement = "top";
  }
  if (time_ago_absolute == null) {
    time_ago_absolute = false;
  }

  function render_timeago_element(d) {
    return (
      <span style={{ cursor: "pointer", ...style }}>
        <RelativeTimeText date={d} live={isLive} />
      </span>
    );
  }

  function iso(d) {
    try {
      return <div style={{ color: "#666" }}>{d.toISOString()}</div>;
    } catch (err) {
      return `${err}`;
    }
  }

  function render_timeago(d) {
    let s;
    try {
      s = d.toLocaleString();
    } catch (err) {
      s = `${err}`;
    }
    const el = render_timeago_element(d);
    if (!click_to_toggle) {
      return el;
    }
    return (
      <Popover
        trigger="click"
        title={s}
        content={() => (
          <>
            <div>{el}</div>
            {iso(d)}
            <ToggleRelativeAndAbsolute />
            {tip}
          </>
        )}
        placement={placement}
      >
        {accessibleLabel ? <span {...interactiveProps}>{el}</span> : el}
      </Popover>
    );
  }

  function render_absolute(d) {
    let s;
    try {
      s = d.toLocaleString();
    } catch (err) {
      s = `${err}`;
    }
    const el = (
      <span
        style={{ cursor: click_to_toggle ? "pointer" : undefined, ...style }}
      >
        {s}
      </span>
    );
    if (!click_to_toggle) {
      return el;
    }
    return (
      <Popover
        trigger="click"
        title={s}
        content={() => (
          <>
            {render_timeago_element(d)}
            {iso(d)}
            <ToggleRelativeAndAbsolute />
          </>
        )}
        placement={placement}
      >
        {accessibleLabel ? <span {...interactiveProps}>{el}</span> : el}
      </Popover>
    );
  }

  const d = is_date(date) ? (date as Date) : new Date(date);
  if (!d.valueOf()) {
    return null;
  }
  try {
    d.toISOString();
  } catch (error) {
    // NOTE: Using isNaN might not work on all browsers, so we use try/except
    // See https://github.com/sagemathinc/cocalc/issues/2069
    return <span>Invalid Date</span>;
  }

  if (time_ago_absolute) {
    return render_absolute(d);
  } else {
    return render_timeago(d);
  }
};

function relativeTimeParts(
  epochMs: number,
  nowMs: number,
): {
  refreshMs?: number;
  text: string;
} {
  const text = relativeTimeText(epochMs, nowMs);
  return {
    refreshMs: msUntilRelativeTimeTextChange(epochMs, nowMs, text),
    text,
  };
}

function relativeTimeText(epochMs: number, nowMs: number): string {
  const elapsedSeconds = Math.abs(nowMs - epochMs) / 1000;
  const seconds = Math.round(elapsedSeconds);
  const suffix = epochMs < nowMs ? "ago" : "from now";
  let unit = "year";
  let value = Math.round(seconds / (365 * 24 * 60 * 60));
  if (seconds < 60) {
    unit = "second";
    value = Math.round(seconds);
  } else if (seconds < 60 * 60) {
    unit = "minute";
    value = Math.round(seconds / 60);
  } else if (seconds < 24 * 60 * 60) {
    unit = "hour";
    value = Math.round(seconds / (60 * 60));
  } else if (seconds < 7 * 24 * 60 * 60) {
    unit = "day";
    value = Math.round(seconds / (24 * 60 * 60));
  } else if (seconds < 30 * 24 * 60 * 60) {
    unit = "week";
    value = Math.round(seconds / (7 * 24 * 60 * 60));
  } else if (seconds < 365 * 24 * 60 * 60) {
    unit = "month";
    value = Math.round(seconds / (30 * 24 * 60 * 60));
  }
  return timeago_formatter(value, unit, suffix, epochMs);
}

const MINUTE = 60;
const HOUR = MINUTE * 60;
const DAY = HOUR * 24;
const MAX_RELATIVE_TIME_REFRESH_MS = DAY * 1000;
const RELATIVE_TIME_SAFETY_REFRESH_MS = 30 * 1000;

let relativeTimeVersion = 0;
let relativeTimeInterval: ReturnType<typeof setInterval> | undefined;
const relativeTimeListeners = new Set<() => void>();

function notifyRelativeTimeListeners() {
  relativeTimeVersion += 1;
  for (const listener of relativeTimeListeners) {
    listener();
  }
}

// One timer for every live relative time. Each mounted label registers when
// its text next changes; the timer is set to the earliest of those, and when it
// fires only the labels that are due re-render. (Each label used to arm its own
// timer that re-rendered every label, and each re-render re-armed every label's
// timer, so the cost grew with the square of the number of visible times.)
interface RelativeTimeEntry {
  deadline: number;
  rerender: () => void;
}
const relativeTimeEntries = new Set<RelativeTimeEntry>();
let relativeTimeTimer: ReturnType<typeof setTimeout> | undefined;
let relativeTimeTimerAt: number | undefined;

function scheduleRelativeTimeTimer(): void {
  let next = Infinity;
  for (const entry of relativeTimeEntries) {
    if (entry.deadline < next) {
      next = entry.deadline;
    }
  }
  if (next === relativeTimeTimerAt) {
    return;
  }
  if (relativeTimeTimer != null) {
    clearTimeout(relativeTimeTimer);
    relativeTimeTimer = undefined;
    relativeTimeTimerAt = undefined;
  }
  if (next === Infinity) {
    return;
  }
  relativeTimeTimerAt = next;
  relativeTimeTimer = setTimeout(
    fireRelativeTimeTimer,
    Math.max(0, next - Date.now()),
  );
}

function fireRelativeTimeTimer(): void {
  relativeTimeTimer = undefined;
  relativeTimeTimerAt = undefined;
  const now = Date.now();
  const due: RelativeTimeEntry[] = [];
  for (const entry of relativeTimeEntries) {
    if (entry.deadline <= now) {
      // set again when the label renders its new text
      entry.deadline = Infinity;
      due.push(entry);
    }
  }
  for (const entry of due) {
    entry.rerender();
  }
  scheduleRelativeTimeTimer();
}

function setRelativeTimeDeadline(
  entry: RelativeTimeEntry,
  deadline: number,
): void {
  entry.deadline = deadline;
  if (relativeTimeTimerAt == null || deadline < relativeTimeTimerAt) {
    scheduleRelativeTimeTimer();
  }
}

function getRelativeTimeSnapshot() {
  return relativeTimeVersion;
}

function getStaticRelativeTimeSnapshot() {
  return 0;
}

function subscribeStaticRelativeTime() {
  return () => {};
}

function subscribeRelativeTime(listener: () => void) {
  relativeTimeListeners.add(listener);
  if (relativeTimeListeners.size === 1) {
    startRelativeTimeClock();
  }
  return () => {
    relativeTimeListeners.delete(listener);
    if (relativeTimeListeners.size === 0) {
      stopRelativeTimeClock();
    }
  };
}

function startRelativeTimeClock() {
  if (relativeTimeInterval == null) {
    relativeTimeInterval = setInterval(
      notifyRelativeTimeListeners,
      RELATIVE_TIME_SAFETY_REFRESH_MS,
    );
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", notifyRelativeTimeListeners);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("focus", notifyRelativeTimeListeners);
  }
}

function stopRelativeTimeClock() {
  if (relativeTimeInterval != null) {
    clearInterval(relativeTimeInterval);
    relativeTimeInterval = undefined;
  }
  if (typeof document !== "undefined") {
    document.removeEventListener(
      "visibilitychange",
      notifyRelativeTimeListeners,
    );
  }
  if (typeof window !== "undefined") {
    window.removeEventListener("focus", notifyRelativeTimeListeners);
  }
}

function msUntilRelativeTimeTextChange(
  epochMs: number,
  nowMs: number,
  currentText: string,
): number {
  if (currentText === "now") {
    return 1000;
  }

  let high = 1000;
  while (
    high < MAX_RELATIVE_TIME_REFRESH_MS &&
    relativeTimeText(epochMs, nowMs + high) === currentText
  ) {
    high *= 2;
  }
  if (
    high >= MAX_RELATIVE_TIME_REFRESH_MS &&
    relativeTimeText(epochMs, nowMs + MAX_RELATIVE_TIME_REFRESH_MS) ===
      currentText
  ) {
    return MAX_RELATIVE_TIME_REFRESH_MS;
  }

  let low = Math.floor(high / 2);
  high = Math.min(high, MAX_RELATIVE_TIME_REFRESH_MS);
  while (high - low > 100) {
    const mid = Math.floor((low + high) / 2);
    if (relativeTimeText(epochMs, nowMs + mid) === currentText) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return Math.max(1000, high);
}

export function RelativeTimeText({
  date,
  live,
}: {
  date: Date;
  live: boolean;
}): React.JSX.Element {
  // Focus, visibility and the safety interval re-render every live label.
  useSyncExternalStore(
    live ? subscribeRelativeTime : subscribeStaticRelativeTime,
    live ? getRelativeTimeSnapshot : getStaticRelativeTimeSnapshot,
    getStaticRelativeTimeSnapshot,
  );
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const entryRef = useRef<RelativeTimeEntry | null>(null);
  const epochMs = date.valueOf();
  const { refreshMs, text } = relativeTimeParts(epochMs, Date.now());

  useEffect(() => {
    if (!live) {
      return;
    }
    const entry: RelativeTimeEntry = { deadline: Infinity, rerender };
    entryRef.current = entry;
    relativeTimeEntries.add(entry);
    return () => {
      // No reschedule here: if this was the earliest deadline, the timer
      // fires early, finds nothing due and reschedules once. Rescanning on
      // every unmount made unmounting a long list quadratic.
      relativeTimeEntries.delete(entry);
      if (entryRef.current === entry) {
        entryRef.current = null;
      }
    };
  }, [live]);

  // After each render: when this label's text changes next.
  useEffect(() => {
    const entry = entryRef.current;
    if (entry == null) {
      return;
    }
    setRelativeTimeDeadline(
      entry,
      refreshMs == null ? Infinity : Date.now() + refreshMs,
    );
  });

  return (
    <time dateTime={date.toISOString()} title="">
      {text}
    </time>
  );
}

interface TimeAgoProps {
  accessibleLabel?: string;
  placement?;
  tip?: string | React.JSX.Element; // optional body of the tip popover with title the original time.
  live?: boolean; // whether or not to auto-update
  style?: CSS;
  date?;
  click_to_toggle?: boolean; // default true
  time_ago_absolute?: boolean;
}

export const TimeAgo: React.FC<TimeAgoProps> = React.memo(
  ({
    accessibleLabel,
    placement,
    tip,
    live,
    style,
    date,
    click_to_toggle = true,
    time_ago_absolute,
  }: TimeAgoElementProps) => {
    const { timeAgoAbsolute } = useAppContext();

    if (!date?.valueOf()) {
      return <></>;
    }

    return (
      <TimeAgoElement
        accessibleLabel={accessibleLabel}
        date={date}
        placement={placement}
        tip={tip}
        live={live}
        time_ago_absolute={time_ago_absolute ?? timeAgoAbsolute ?? false}
        style={style}
        click_to_toggle={click_to_toggle}
      />
    );
  },
  (props, next) => {
    // areEqual
    return !(
      is_different_date(props.date, next.date) ||
      misc_is_different(props, next, [
        "accessibleLabel",
        "placement",
        "tip",
        "live",
        "click_to_toggle",
        "style",
        "time_ago_absolute",
      ])
    );
  },
);

function ToggleRelativeAndAbsolute({}) {
  const { timeAgoAbsolute, setTimeAgoAbsolute } = useAppContext();
  if (setTimeAgoAbsolute == null) {
    return null;
  }

  return (
    <div style={{ marginTop: "10px", textAlign: "center" }}>
      <Radio.Group
        onChange={() => {
          setTimeAgoAbsolute?.(!timeAgoAbsolute);
        }}
        value={timeAgoAbsolute ? "absolute" : "relative"}
        optionType="button"
        buttonStyle="solid"
        size="small"
      >
        <Radio value="relative">Relative</Radio>
        <Radio value="absolute">Absolute</Radio>
      </Radio.Group>
    </div>
  );
}

/*
I had to disable this for now since @cocalc/frontend/i18n doesn't support the nextjs app.

//import { labels } from "@cocalc/frontend/i18n";

 import { useIntl } from "react-intl";
const intl = useIntl();
        <Radio value="relative">{intl.formatMessage(labels.relative)}</Radio>
        <Radio value="absolute">{intl.formatMessage(labels.absolute)}</Radio>

*/
