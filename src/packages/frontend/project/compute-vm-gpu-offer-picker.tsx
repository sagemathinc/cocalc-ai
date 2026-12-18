/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The GPU list of the create dialog: one list of GPU machines across the
// "gpu" providers, filtered by what a person chooses by (GPU memory, location,
// typical startup time, price) and sorted by price. A radio group: arrow keys
// move between machines, and every fact is text, not only color.

import {
  Button,
  Empty,
  Radio,
  Segmented,
  Select,
  Space,
  Tag,
  Typography,
} from "antd";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import {
  R2_REGION_LABELS,
  R2_REGIONS,
  type R2Region,
} from "@cocalc/util/consts";
import type { ComputeVmAvailability } from "./compute-vm-providers/types";
import {
  filterGpuOffers,
  offerGpuLabel,
  type GpuOffer,
  type GpuOfferFilters,
  type GpuOfferSort,
} from "./compute-vm-gpu-offers";

const MEMORY_CHOICES = [
  { label: "Any", value: 0 },
  { label: "16 GB+", value: 16 },
  { label: "24 GB+", value: 24 },
  { label: "48 GB+", value: 48 },
  { label: "80 GB+", value: 80 },
] as const;

const PRICE_CHOICES = [
  { label: "Any price", value: 0 },
  { label: "Up to $0.50/hour", value: 0.5 },
  { label: "Up to $1/hour", value: 1 },
  { label: "Up to $2/hour", value: 2 },
  { label: "Up to $5/hour", value: 5 },
] as const;

const SORT_CHOICES: { label: string; value: GpuOfferSort }[] = [
  { label: "Cheapest first", value: "price" },
  { label: "Most GPU memory first", value: "memory" },
  { label: "Fastest start first", value: "start" },
];

const AVAILABILITY_TEXT: Record<ComputeVmAvailability, string> = {
  high: "Usually available",
  medium: "Often available",
  low: "Limited availability",
  unknown: "Availability not reported",
};
const AVAILABILITY_COLOR: Record<ComputeVmAvailability, string | undefined> = {
  high: "green",
  medium: "blue",
  low: "orange",
  unknown: undefined,
};

const SHOWN_AT_FIRST = 8;

export function money(usd: number | undefined): string {
  if (usd == null || !Number.isFinite(usd)) return "price not available";
  return `$${usd < 10 ? usd.toFixed(2) : usd.toFixed(0)}/hour`;
}

export interface GpuOfferPickerProps {
  offers: readonly GpuOffer[];
  /** key of the chosen offer */
  value?: string;
  onChange: (offer: GpuOffer) => void;
  disabled?: boolean;
  /** Filters to start with (e.g. the GPU memory a course needs). */
  initialFilters?: GpuOfferFilters;
}

export function GpuOfferPicker({
  offers,
  value,
  onChange,
  disabled,
  initialFilters,
}: GpuOfferPickerProps) {
  const [minMemory, setMinMemory] = useState<number>(
    initialFilters?.minGpuMemoryGb ?? 0,
  );
  const [area, setArea] = useState<R2Region | "any">(
    initialFilters?.area ?? "any",
  );
  const [maxPrice, setMaxPrice] = useState<number>(
    initialFilters?.maxHourlyUsd ?? 0,
  );
  const [fastOnly, setFastOnly] = useState(false);
  const [sort, setSort] = useState<GpuOfferSort>("price");
  const [showAll, setShowAll] = useState(false);
  // a name of its own: radios of one name in a form are one native group
  const radioName = useId();

  // the standard regions, in their usual order, with how many machines each
  // has (a region without GPU machines isn't listed)
  const areas = useMemo(() => {
    const counts = new Map<R2Region, number>();
    for (const o of offers) counts.set(o.area, (counts.get(o.area) ?? 0) + 1);
    return R2_REGIONS.filter((r) => counts.has(r)).map((r) => ({
      region: r,
      count: counts.get(r) ?? 0,
    }));
  }, [offers]);
  const [wrapper, narrow] = useNarrow(NARROW_PX);
  const fastestStart = useMemo(
    () =>
      Math.min(
        ...offers.map((o) => o.typicalStartMinutes ?? Number.POSITIVE_INFINITY),
      ),
    [offers],
  );

  const shown = useMemo(
    () =>
      filterGpuOffers(
        offers,
        {
          minGpuMemoryGb: minMemory || undefined,
          area: area === "any" ? undefined : area,
          maxHourlyUsd: maxPrice || undefined,
          maxStartMinutes:
            fastOnly && Number.isFinite(fastestStart)
              ? fastestStart
              : undefined,
        },
        sort,
      ),
    [offers, minMemory, area, maxPrice, fastOnly, fastestStart, sort],
  );
  // the chosen offer stays visible even when the list is collapsed
  const visible = showAll
    ? shown
    : [
        ...shown.slice(0, SHOWN_AT_FIRST),
        ...shown.slice(SHOWN_AT_FIRST).filter((o) => o.key === value),
      ];
  const filtered = minMemory > 0 || area !== "any" || maxPrice > 0 || fastOnly;

  return (
    <div ref={wrapper}>
      <Space wrap size={[16, 8]} style={{ marginBottom: 12 }}>
        <Space direction="vertical" size={2}>
          <Typography.Text id="gpu-offer-memory-label" strong>
            GPU memory
          </Typography.Text>
          <Segmented
            name={`${radioName}-memory`}
            aria-labelledby="gpu-offer-memory-label"
            options={MEMORY_CHOICES.map((c) => ({ ...c }))}
            value={minMemory}
            onChange={(v) => setMinMemory(Number(v))}
            disabled={disabled}
          />
        </Space>
        <Space direction="vertical" size={2}>
          <Typography.Text id="gpu-offer-area-label" strong>
            Location
          </Typography.Text>
          <Select
            aria-labelledby="gpu-offer-area-label"
            style={{ minWidth: 240 }}
            value={area}
            onChange={setArea}
            disabled={disabled}
            options={[
              { label: "Anywhere", value: "any" },
              ...areas.map(({ region, count }) => ({
                label: `${R2_REGION_LABELS[region]} (${count})`,
                value: region,
              })),
            ]}
          />
        </Space>
        <Space direction="vertical" size={2}>
          <Typography.Text id="gpu-offer-price-label" strong>
            Price
          </Typography.Text>
          <Select
            aria-labelledby="gpu-offer-price-label"
            style={{ minWidth: 170 }}
            value={maxPrice}
            onChange={setMaxPrice}
            disabled={disabled}
            options={PRICE_CHOICES.map((c) => ({ ...c }))}
          />
        </Space>
        <Space direction="vertical" size={2}>
          <Typography.Text id="gpu-offer-sort-label" strong>
            Sort
          </Typography.Text>
          <Select
            aria-labelledby="gpu-offer-sort-label"
            style={{ minWidth: 200 }}
            value={sort}
            onChange={setSort}
            disabled={disabled}
            options={SORT_CHOICES}
          />
        </Space>
        {Number.isFinite(fastestStart) && (
          <Space direction="vertical" size={2}>
            <Typography.Text id="gpu-offer-start-label" strong>
              Startup
            </Typography.Text>
            <Segmented
              name={`${radioName}-start`}
              aria-labelledby="gpu-offer-start-label"
              options={[
                { label: "Any", value: "any" },
                { label: `Fastest (~${fastestStart} min)`, value: "fast" },
              ]}
              value={fastOnly ? "fast" : "any"}
              onChange={(v) => setFastOnly(v === "fast")}
              disabled={disabled}
            />
          </Space>
        )}
      </Space>

      {shown.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={
            offers.length === 0
              ? "No GPU machines can be created right now."
              : "No GPU machine matches these filters."
          }
        >
          {filtered && (
            <Button
              onClick={() => {
                setMinMemory(0);
                setArea("any");
                setMaxPrice(0);
                setFastOnly(false);
              }}
            >
              Show all GPU machines
            </Button>
          )}
        </Empty>
      ) : (
        <>
          {!narrow && <GpuOfferHeader />}
          <Radio.Group
            name={radioName}
            aria-label="GPU machine"
            value={value}
            disabled={disabled}
            onChange={(e) => {
              const offer = shown.find((o) => o.key === e.target.value);
              if (offer) onChange(offer);
            }}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 6,
              width: "100%",
            }}
          >
            {visible.map((offer) => (
              <GpuOfferRow key={offer.key} offer={offer} narrow={narrow} />
            ))}
          </Radio.Group>
          {shown.length > SHOWN_AT_FIRST && (
            <Button
              type="link"
              style={{ paddingLeft: 0, marginTop: 4 }}
              aria-expanded={showAll}
              onClick={() => setShowAll(!showAll)}
            >
              {showAll ? "Show fewer" : `Show all ${shown.length} GPU machines`}
            </Button>
          )}
        </>
      )}
    </div>
  );
}

// Below this width the rows stack instead of being columns.
const NARROW_PX = 640;

// One set of column widths for the header and every row, so the columns line
// up: the machine and its location share what's left after the fixed ones.
const COLUMNS = "minmax(0, 1.4fr) minmax(0, 1.2fr) 6.5em 6.5em 12.5em";
const ROW_BORDER = 1;
const ROW_PADDING = "8px 12px";
// the radio's circle and the gap after it
const RADIO_INDENT = 24;

/** [ref, narrow]: whether the element is narrower than px (wide until
 * measured, e.g. in tests). */
function useNarrow(px: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (el == null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) =>
      setNarrow(entry.contentRect.width < px),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [px]);
  return [ref, narrow] as const;
}

function gridStyle(narrow: boolean): CSSProperties {
  return narrow
    ? { display: "flex", flexDirection: "column", rowGap: 2 }
    : {
        display: "grid",
        gridTemplateColumns: COLUMNS,
        columnGap: 16,
        alignItems: "start",
      };
}

function GpuOfferHeader() {
  const label = (text: string, end?: boolean) => (
    <Typography.Text
      type="secondary"
      style={{ fontSize: "0.85em", textAlign: end ? "end" : undefined }}
    >
      {text}
    </Typography.Text>
  );
  // the same columns as the rows; the rows say each fact in words, so a
  // screen reader doesn't need these
  return (
    <div
      aria-hidden
      style={{
        ...gridStyle(false),
        padding: ROW_PADDING,
        paddingTop: 0,
        paddingBottom: 4,
        paddingInlineStart: `calc(12px + ${ROW_BORDER + RADIO_INDENT}px)`,
        paddingInlineEnd: 12 + ROW_BORDER,
      }}
    >
      {label("GPU")}
      {label("Location")}
      {label("Start", true)}
      {label("Price", true)}
      {label("Availability")}
    </div>
  );
}

function Cell({
  main,
  detail,
  end,
  strong,
}: {
  main: ReactNode;
  detail?: ReactNode;
  end?: boolean;
  strong?: boolean;
}) {
  return (
    <div style={{ minWidth: 0, textAlign: end ? "end" : undefined }}>
      <Typography.Text strong={strong}>{main}</Typography.Text>
      {detail != null && (
        <div>
          <Typography.Text type="secondary" style={{ fontSize: "0.9em" }}>
            {detail}
          </Typography.Text>
        </div>
      )}
    </div>
  );
}

function GpuOfferRow({ offer, narrow }: { offer: GpuOffer; narrow: boolean }) {
  const availability = offer.availability ?? "unknown";
  const memory =
    offer.gpuMemoryGb != null
      ? `${offer.gpuMemoryGb} GB${offer.gpuCount > 1 ? " each" : ""}`
      : "memory not reported";
  const specs = [
    offer.cpu != null ? `${offer.cpu} vCPU` : undefined,
    offer.ramGb != null ? `${Math.round(offer.ramGb)} GB RAM` : undefined,
    offer.providerLabel,
  ]
    .filter(Boolean)
    .join(" · ");
  const start =
    offer.typicalStartMinutes != null
      ? `~${offer.typicalStartMinutes} min`
      : "not known";
  return (
    <Radio
      value={offer.key}
      style={{
        display: "flex",
        alignItems: "flex-start",
        width: "100%",
        padding: ROW_PADDING,
        border: `${ROW_BORDER}px solid ${UI_COLORS.border}`,
        borderRadius: 8,
        marginInlineEnd: 0,
      }}
      styles={{ label: { flex: 1, minWidth: 0, paddingInlineEnd: 0 } }}
    >
      <div style={gridStyle(narrow)}>
        <Cell
          main={
            <>
              <Typography.Text strong>{offerGpuLabel(offer)}</Typography.Text>{" "}
              {memory}
            </>
          }
          detail={specs}
        />
        <Cell main={R2_REGION_LABELS[offer.area]} detail={offer.region} />
        <Cell
          main={narrow ? `${start} typical start` : start}
          detail={narrow ? undefined : "typical start"}
          end={!narrow}
        />
        <Cell main={money(offer.hourlyUsd)} strong end={!narrow} />
        <div>
          <Tag
            color={AVAILABILITY_COLOR[availability]}
            style={{ marginInlineEnd: 0, whiteSpace: "normal" }}
          >
            {AVAILABILITY_TEXT[availability]}
          </Tag>
        </div>
      </div>
    </Radio>
  );
}

const KIND_CHOICES = [
  {
    value: "gpu" as const,
    title: "GPU",
    description:
      "Train or run models in notebooks with an NVIDIA GPU. Your /home is saved to the cloud.",
  },
  {
    value: "cpu" as const,
    title: "CPU",
    description: "General computing without a GPU, on Linux or Windows.",
  },
];

/** The first choice of the create dialog: a GPU machine or a CPU one. */
export function VmKindChooser({
  value,
  onChange,
  gpuAvailable,
  disabled,
}: {
  value: "gpu" | "cpu";
  onChange: (kind: "gpu" | "cpu") => void;
  gpuAvailable: boolean;
  disabled?: boolean;
}) {
  const radioName = useId();
  return (
    <Radio.Group
      name={radioName}
      aria-label="Kind of virtual machine"
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      style={{
        display: "flex",
        gap: 12,
        flexWrap: "wrap",
        width: "100%",
        marginBottom: 16,
      }}
    >
      {KIND_CHOICES.map((choice) => {
        const unavailable = choice.value === "gpu" && !gpuAvailable;
        const selected = value === choice.value;
        return (
          <Radio
            key={choice.value}
            value={choice.value}
            disabled={unavailable}
            style={{
              flex: "1 1 240px",
              padding: "12px 16px",
              borderRadius: 10,
              marginInlineEnd: 0,
              border: `${selected ? 2 : 1}px solid ${
                selected ? UI_COLORS.primary : UI_COLORS.border
              }`,
              background: selected ? UI_COLORS.selected : undefined,
            }}
          >
            <Typography.Text strong style={{ fontSize: "1.1em" }}>
              {choice.title}
            </Typography.Text>
            <br />
            <Typography.Text type="secondary">
              {unavailable
                ? "No GPU machines can be created right now."
                : choice.description}
            </Typography.Text>
          </Radio>
        );
      })}
    </Radio.Group>
  );
}
