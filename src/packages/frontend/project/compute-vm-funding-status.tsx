/*
 * This file is part of CoCalc: Copyright 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { Descriptions, Progress, Space, Typography } from "antd";
import type { ComputeVmFundingStatus } from "@cocalc/util/compute-vm-funding";
import { PERSONAL_VM_STOPPED_RULE } from "@cocalc/util/compute-vm-funding";
import { moneyToCurrency, toDecimal } from "@cocalc/util/money";
import { TimeAgo } from "@cocalc/frontend/components/time-ago";
import { useEffect, useState } from "react";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import type { CourseFundingSourceSummary } from "@cocalc/conat/hub/api/compute-funding";
import FundingHelp from "./compute-funding-help";
import CourseRetention from "./compute-course-retention";

export function vmFundingAmounts(
  funding: ComputeVmFundingStatus,
  course?: CourseFundingSourceSummary,
): {
  remaining?: string;
  total?: string;
  percentRemaining?: number;
} {
  if (funding.source.kind === "course" && !course) return {};
  const remaining = course
    ? toDecimal(course.authorized_usd)
        .minus(course.spent_usd)
        .minus(course.released_usd)
        .toFixed()
    : (funding.remaining_usd ?? funding.committed_usd);
  if (remaining == null) return {};
  const total = course
    ? toDecimal(course.authorized_usd)
    : toDecimal(funding.spent_usd).plus(remaining);
  const percentRemaining = total.eq(0)
    ? 0
    : Math.max(
        0,
        Math.min(100, toDecimal(remaining).div(total).mul(100).toNumber()),
      );
  return { remaining, total: total.toFixed(), percentRemaining };
}

export default function VmFundingStatus({
  funding,
  now = Date.now(),
  compact = false,
  courseBudget,
}: {
  funding?: ComputeVmFundingStatus;
  now?: number;
  compact?: boolean;
  courseBudget?: CourseFundingSourceSummary;
}) {
  const [loadedBudget, setLoadedBudget] =
    useState<CourseFundingSourceSummary>();
  const [budgetFailed, setBudgetFailed] = useState(false);
  const grantId =
    funding?.source.kind === "course" ? funding.source.grant_id : undefined;
  const api = webapp_client.conat_client?.hub?.computeFunding;
  useEffect(() => {
    setLoadedBudget(undefined);
    if (!grantId || courseBudget || !api) return;
    let active = true,
      pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const result = await api.listSources({ include_inactive: true });
        if (active) {
          setLoadedBudget(
            result.sources.find((source) => source.grant_id === grantId),
          );
          setBudgetFailed(false);
        }
      } catch {
        if (active) setBudgetFailed(true);
      } finally {
        pending = false;
      }
    };
    void load();
    const timer = setInterval(load, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [api, grantId, courseBudget]);
  if (!funding) return null;
  const personal = funding.source.kind === "personal";
  const course =
    courseBudget ??
    (loadedBudget?.grant_id === grantId ? loadedBudget : undefined);
  const amounts = vmFundingAmounts(funding, course);
  const asOf = Date.parse(funding.as_of);
  const stale =
    budgetFailed ||
    !Number.isFinite(asOf) ||
    now - asOf > 45_000 ||
    asOf > now + 5_000;
  const fundingLabel = personal ? "Personal funding" : "Course funding";
  const minutesLeft = course?.forecast_exhausts_at
    ? Math.max(0, (Date.parse(course.forecast_exhausts_at) - now) / 60000)
    : undefined;
  const runtime =
    minutesLeft == null
      ? undefined
      : minutesLeft >= 1440
        ? `${Number((minutesLeft / 1440).toFixed(1))} days`
        : minutesLeft >= 60
          ? `${Number((minutesLeft / 60).toFixed(1))} hours`
          : `${Math.floor(minutesLeft)} minutes`;
  const summary = (
    <section aria-label={`${fundingLabel} summary`}>
      <Space orientation="vertical" size={2} style={{ width: "100%" }}>
        <Typography.Text strong>{fundingLabel}</Typography.Text>
        {amounts.remaining != null && amounts.total != null ? (
          <>
            <Typography.Text
              strong={!compact}
              style={compact ? undefined : { fontSize: 20 }}
            >
              {moneyToCurrency(amounts.remaining)} (of{" "}
              {moneyToCurrency(amounts.total)}) remaining
            </Typography.Text>
            <Progress
              aria-label={`${fundingLabel}: credit used, ${moneyToCurrency(amounts.remaining)} remaining of ${moneyToCurrency(amounts.total)}`}
              percent={100 - (amounts.percentRemaining ?? 100)}
              showInfo={false}
              size="small"
              status={
                (amounts.percentRemaining ?? 100) <= 20 ? "exception" : "normal"
              }
            />
          </>
        ) : (
          <Typography.Text type="secondary">
            {personal
              ? "VM funding unavailable."
              : "See Compute budget in the course for this student's balance."}
          </Typography.Text>
        )}
        {runtime && funding.state === "running" && (
          <Typography.Text type="secondary">
            Can run for about {runtime}
            <FundingHelp title="Remaining runtime">
              Estimated time before usable course credit runs out or a course
              budget or payer spending limit is reached, at the current reported
              cost of all VMs using this grant. Disk and network reserves are
              excluded from available runtime credit. Prices, network traffic,
              other VMs, and delayed usage reports can change this estimate.
              Your shutdown timer can stop this VM earlier.
            </FundingHelp>
          </Typography.Text>
        )}
        <Typography.Text type="secondary">
          {funding.committed_usd != null
            ? `${moneyToCurrency(funding.committed_usd)} reserved`
            : "VM reservation unavailable"}
          <FundingHelp title="Reserved credit">
            Credit set aside for this VM's next running interval, retained
            disks, and maximum approved network charges. This is part of your
            remaining credit, not an additional charge or money already spent.
            Actual usage is charged against it; unused reserves become available
            again when the remaining costs are settled. Stopping compute does
            not stop disk charges.
          </FundingHelp>
        </Typography.Text>
        {funding.state === "stopped" && (
          <Typography.Text type="secondary">
            Stopped
            {funding.stopped_at && (
              <>
                {" "}
                <TimeAgo date={new Date(funding.stopped_at)} />
              </>
            )}
            {funding.stopped_vm === "kept"
              ? "; from now on its disk is charged to your account, like that of your other VMs."
              : "; its disk uses reserved credit until the reserve ends."}
          </Typography.Text>
        )}
        <CourseRetention
          until={funding.retained_until}
          pending={funding.state === "pending"}
          compact={compact}
        />
        {stale && (
          <Typography.Text type="warning" role="alert">
            Funding status is out of date.
          </Typography.Text>
        )}
      </Space>
    </section>
  );
  if (compact) return summary;
  return (
    <section
      aria-label={personal ? "VM personal funding" : "VM course funding"}
    >
      {summary}
      <details style={{ marginTop: 12 }}>
        <summary style={{ cursor: "pointer" }}>Funding details</summary>
        <Descriptions
          style={{ marginTop: 12 }}
          size="small"
          column={1}
          styles={{
            label: { maxWidth: 160 },
            content: { overflowWrap: "anywhere" },
          }}
        >
          <Descriptions.Item label="Funding state">
            {
              {
                pending: "Pending",
                running: "Running",
                stopped: "Stopped",
                settling: "Finalizing charges",
                closed: "Settled",
              }[funding.state]
            }
          </Descriptions.Item>
          <Descriptions.Item label="VM charges recorded">
            {moneyToCurrency(funding.spent_usd)}
          </Descriptions.Item>
          <Descriptions.Item
            label={personal ? "Unspent VM funding" : "Unspent course credit"}
          >
            {amounts.remaining == null
              ? "Unavailable"
              : moneyToCurrency(amounts.remaining)}
          </Descriptions.Item>
          {amounts.total != null && (
            <Descriptions.Item
              label={personal ? "VM funding amount" : "Course allocation"}
            >
              {moneyToCurrency(amounts.total)}
            </Descriptions.Item>
          )}
          <Descriptions.Item label="Reserved for this VM">
            {funding.committed_usd == null
              ? "Unavailable"
              : moneyToCurrency(funding.committed_usd)}
          </Descriptions.Item>
          {funding.protected_storage_usd != null && (
            <Descriptions.Item label="Protected storage and cleanup">
              {moneyToCurrency(funding.protected_storage_usd)}
            </Descriptions.Item>
          )}
          {funding.egress_cap_usd != null && (
            <Descriptions.Item
              label={
                personal
                  ? "Maximum personal network charge"
                  : "Maximum sponsored network charge"
              }
            >
              {moneyToCurrency(funding.egress_cap_usd)}
            </Descriptions.Item>
          )}
          {funding.authorized_until && (
            <Descriptions.Item label="Runtime authorized until">
              <TimeAgo date={new Date(funding.authorized_until)} />
            </Descriptions.Item>
          )}
          {funding.stop_at && (
            <Descriptions.Item label="Service authorization">
              {Date.parse(funding.stop_at) <= now ? "Ended " : "Renews before "}
              <TimeAgo date={new Date(funding.stop_at)} />
            </Descriptions.Item>
          )}
          {funding.storage_funded_until && (
            <Descriptions.Item label="Storage reserve ends">
              <TimeAgo date={new Date(funding.storage_funded_until)} />
              {!personal && " (the VM is kept for a limited time)"}
            </Descriptions.Item>
          )}
          <Descriptions.Item label="Updated">
            {Number.isFinite(asOf) ? (
              <TimeAgo date={new Date(asOf)} />
            ) : (
              "Unavailable"
            )}
          </Descriptions.Item>
        </Descriptions>
      </details>
      <Typography.Paragraph type="secondary">
        {personal
          ? `Charges use your approved personal limit. ${
              funding.stopped_vm === "kept"
                ? PERSONAL_VM_STOPPED_RULE
                : "Nothing is charged after the storage reserve ends. The VM's disk can be deleted after that: review personal funding again to keep it, or copy what you need."
            } `
          : "Course funding does not authorize personal charges. "}
        Deleting this VM removes its software and remote data, not notebooks
        saved in your CoCalc project. VM files are not backed up automatically.
      </Typography.Paragraph>
    </section>
  );
}
