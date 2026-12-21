/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
/admin/releases: release records, their immutable plans, approvals and event
timelines.

- The list shows every release, newest first, as a timeline.
- A release's page shows its plan exactly as the hub stored it, the plan's
  SHA-256, and its event timeline (the audit trail).
- Approve sends the release number and the plan hash shown on this page; the
  hub refuses unless that is the stored plan, and requires fresh auth with a
  second factor (the fresh-auth dialog opens when needed).
- Any admin can record a review verdict, which is a timeline entry only.
*/

import {
  Alert,
  Button,
  Descriptions,
  Empty,
  Input,
  Select,
  Space,
  Spin,
  Tag,
  Timeline,
  Typography,
} from "antd";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  ReleaseEvent,
  ReleaseEventKind,
  ReleaseRecord,
  ReleaseReviewVerdict,
  ReleaseStatus,
} from "@cocalc/conat/hub/api/releases";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { TimeAgo } from "@cocalc/frontend/components";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { isValidUUID } from "@cocalc/util/misc";
import { releasePlanSha256 } from "@cocalc/util/release-plan";

const { Paragraph, Text, Title } = Typography;

const STATUS_TAG: Record<ReleaseStatus, { color: string; label: string }> = {
  draft: { color: "default", label: "Draft" },
  approved: { color: "processing", label: "Approved" },
  running: { color: "warning", label: "Running" },
  completed: { color: "success", label: "Completed" },
  stopped: { color: "error", label: "Stopped" },
};

const EVENT_LABEL: Record<ReleaseEventKind, string> = {
  created: "Plan created",
  approved: "Approved",
  run_started: "Run started",
  step_started: "Step started",
  step_finished: "Step finished",
  run_completed: "Run completed",
  run_stopped: "Run stopped",
  verified: "Verified by the runner",
  review_verdict: "Review verdict",
  note: "Note",
};

const EXPIRY_OPTIONS = [
  { value: 3600, label: "1 hour" },
  { value: 4 * 3600, label: "4 hours" },
  { value: 8 * 3600, label: "8 hours" },
  { value: 24 * 3600, label: "24 hours" },
];

const VERDICTS: ReleaseReviewVerdict[] = ["CLEAR", "HOLD", "MUST"];

function hub() {
  return webapp_client.conat_client.hub.releases;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : `${err}`;
}

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

// The status is always shown as text; the tag color only repeats it.
export function ReleaseStatusTag({ status }: { status: ReleaseStatus }) {
  const tag = STATUS_TAG[status] ?? { color: "default", label: status };
  return <Tag color={tag.color}>{tag.label}</Tag>;
}

export function ReleasesAdmin({
  releaseNumber,
  onOpenRelease,
  onCloseRelease,
}: {
  releaseNumber?: number;
  onOpenRelease: (number: number) => void;
  onCloseRelease?: () => void;
}) {
  // The hub authorizes every call; this only avoids calls that would fail.
  const isAdmin = !!useTypedRedux("account", "is_admin");
  if (!isAdmin) {
    return (
      <Alert
        type="info"
        showIcon
        title="Releases are only available to site administrators."
      />
    );
  }
  if (releaseNumber == null) {
    return <ReleaseList onOpenRelease={onOpenRelease} />;
  }
  // A new component per release: no state, form input or pending request
  // carries over from the release shown before.
  return (
    <ReleaseDetail
      key={releaseNumber}
      number={releaseNumber}
      onOpenRelease={onOpenRelease}
      onClose={onCloseRelease}
    />
  );
}

function ReleaseList({
  onOpenRelease,
}: {
  onOpenRelease: (number: number) => void;
}) {
  const [releases, setReleases] = useState<ReleaseRecord[] | null>(null);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const loadedOnce = releases != null;
  useEffect(() => {
    // after navigating here (e.g. back from a release), focus the list
    if (loadedOnce) heading.current?.focus();
  }, [loadedOnce]);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const list = await hub().list({ limit: 200 });
        if (active) setReleases(list);
      } catch (err) {
        if (active) setError(errorText(err));
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  if (error) {
    return (
      <Alert
        type="error"
        showIcon
        title="Failed to load releases"
        description={error}
      />
    );
  }
  if (releases == null) return <Spin aria-label="Loading releases" />;
  if (releases.length === 0) {
    return <Empty description="No releases yet" />;
  }
  return (
    <section aria-labelledby="admin-releases-list-title">
      <Title
        level={3}
        id="admin-releases-list-title"
        tabIndex={-1}
        ref={heading}
      >
        All releases
      </Title>
      <Timeline
        items={releases.map((release) => ({
          key: release.number,
          content: (
            <Space wrap size="small">
              <Button
                type="link"
                style={{ padding: 0 }}
                onClick={() => onOpenRelease(release.number)}
              >
                Release {release.number}: {release.title}
              </Button>
              <ReleaseStatusTag status={release.status} />
              <Text type="secondary">
                created <TimeAgo date={release.created} />
              </Text>
            </Space>
          ),
        }))}
      />
    </section>
  );
}

type Loaded = {
  release: ReleaseRecord;
  plan: Record<string, unknown>;
  events: ReleaseEvent[];
};

function ReleaseDetail({
  number,
  onOpenRelease,
  onClose,
}: {
  number: number;
  onOpenRelease: (number: number) => void;
  onClose?: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  // Outlives the forms, which disappear when the status changes.
  const [notice, setNotice] = useState("");
  // After an approve or a verdict, actions stay hidden until a reload has
  // succeeded, so a done action never looks repeatable on stale data.
  const [actionsHidden, setActionsHidden] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  // Only the newest request may update the page, and only with the release
  // it asked for; a late response is ignored.
  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    try {
      const result = await hub().get({ number });
      if (mine !== generation.current) return;
      if (result?.release?.number !== number) {
        throw Error(`the hub returned a different release than ${number}`);
      }
      setLoaded(result);
      setError("");
      setActionsHidden(false);
    } catch (err) {
      if (mine === generation.current) setError(errorText(err));
    }
  }, [number]);

  useEffect(() => {
    setLoaded(null);
    setNotice("");
    load();
    return () => {
      // unmounted or switched release: drop any response still in flight
      generation.current += 1;
    };
  }, [load]);

  // Focus the release's heading once it is shown (navigation moved here).
  const ready = loaded != null && loaded.release.number === number;
  useEffect(() => {
    if (ready) heading.current?.focus();
  }, [ready]);

  const back = onClose ? <Button onClick={onClose}>All releases</Button> : null;

  if (error && loaded == null) {
    return (
      <Space orientation="vertical" style={{ width: "100%" }}>
        {back}
        <Alert
          type="error"
          showIcon
          title={`Failed to load release ${number}`}
          description={error}
        />
      </Space>
    );
  }
  // Never show or act on a release other than the one this page is for.
  if (loaded == null || loaded.release.number !== number) {
    return <Spin aria-label={`Loading release ${number}`} />;
  }
  const { release, plan, events } = loaded;
  // Every id, label and action below uses the loaded record's number.
  const shown = release.number;
  const actionsAvailable = !actionsHidden;

  return (
    <Space orientation="vertical" size="large" style={{ width: "100%" }}>
      {back}
      <div>
        <Title
          level={3}
          style={{ marginBottom: 4 }}
          tabIndex={-1}
          ref={heading}
        >
          Release {release.number}: {release.title}
        </Title>
        <ReleaseStatusTag status={release.status} />
      </div>
      <div aria-live="polite">
        {notice ? <Alert type="success" showIcon title={notice} /> : null}
        {error ? (
          <Alert
            type="error"
            showIcon
            title={`Failed to reload release ${shown}`}
            description={error}
            action={<Button onClick={() => load()}>Reload</Button>}
          />
        ) : null}
      </div>
      <Descriptions
        bordered
        size="small"
        column={1}
        items={[
          { key: "site", label: "Site", children: release.site },
          { key: "action", label: "Action", children: release.action },
          {
            key: "plan",
            label: "Plan SHA-256",
            children: (
              <Text code copyable style={{ wordBreak: "break-all" }}>
                {release.plan_sha256}
              </Text>
            ),
          },
          {
            key: "binding",
            label: "Binding SHA-256",
            children: (
              <Text code style={{ wordBreak: "break-all" }}>
                {release.binding_sha256}
              </Text>
            ),
          },
          {
            key: "commits",
            label: "Commits",
            children: <NameList entries={release.commits} />,
          },
          {
            key: "digests",
            label: "Executable digests",
            children: <NameList entries={release.digests} />,
          },
          ...(release.supersedes != null
            ? [
                {
                  key: "supersedes",
                  label: "Supersedes",
                  children: (
                    <Button
                      type="link"
                      style={{ padding: 0 }}
                      onClick={() => onOpenRelease(release.supersedes!)}
                    >
                      Release {release.supersedes}
                    </Button>
                  ),
                },
              ]
            : []),
          ...(release.approval_id
            ? [
                {
                  key: "approval",
                  label: "Approval",
                  children: <Text code>{release.approval_id}</Text>,
                },
              ]
            : []),
          {
            key: "created",
            label: "Created",
            children: <TimeAgo date={release.created} />,
          },
        ]}
      />
      <section aria-labelledby={`release-${shown}-plan`}>
        <Title level={4} id={`release-${shown}-plan`}>
          Plan
        </Title>
        <Paragraph type="secondary">
          This is the plan exactly as the hub stored it. Approving signs this
          plan, identified by its SHA-256 above.
        </Paragraph>
        <pre
          tabIndex={0}
          aria-label={`Plan of release ${shown}`}
          style={{
            background: UI_COLORS.codeBg,
            color: UI_COLORS.codeText,
            border: `1px solid ${UI_COLORS.border}`,
            borderRadius: 6,
            padding: 12,
            maxHeight: 480,
            overflow: "auto",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {JSON.stringify(plan, null, 2)}
        </pre>
      </section>
      {actionsAvailable && release.status === "draft" ? (
        <ApproveRelease
          release={release}
          plan={plan}
          onApproved={async () => {
            setNotice(`Release ${shown} approved`);
            setActionsHidden(true);
            await load();
          }}
        />
      ) : null}
      {actionsAvailable ? (
        <ReviewVerdictForm
          number={shown}
          onRecorded={async () => {
            setNotice("Verdict recorded");
            setActionsHidden(true);
            await load();
          }}
        />
      ) : null}
      <section aria-labelledby={`release-${shown}-timeline`}>
        <Title level={4} id={`release-${shown}-timeline`}>
          Timeline
        </Title>
        <Timeline
          items={events.map((event) => ({
            key: event.seq,
            content: <EventEntry event={event} />,
          }))}
        />
      </section>
    </Space>
  );
}

function NameList({ entries }: { entries: Record<string, string> }) {
  return (
    <ul style={{ margin: 0, paddingInlineStart: 18 }}>
      {Object.entries(entries).map(([name, value]) => (
        <li key={name}>
          {name}:{" "}
          <Text code style={{ wordBreak: "break-all" }}>
            {value}
          </Text>
        </li>
      ))}
    </ul>
  );
}

function EventEntry({ event }: { event: ReleaseEvent }) {
  const detail = event.detail ?? {};
  return (
    <div>
      <Space wrap size="small">
        <Text strong>
          {event.seq}. {EVENT_LABEL[event.kind] ?? event.kind}
        </Text>
        <Text type="secondary">
          <TimeAgo date={event.created} />
        </Text>
        <Text type="secondary">by {event.actor_account_id}</Text>
      </Space>
      {event.kind === "review_verdict" ? (
        <div>
          <Text strong>Verdict: {`${detail.verdict ?? ""}`}</Text>
          {detail.reviewer ? <span> from {`${detail.reviewer}`}</span> : null}
          {detail.ref ? <span> on {`${detail.ref}`}</span> : null}
          {detail.note ? <Paragraph>{`${detail.note}`}</Paragraph> : null}
        </div>
      ) : Object.keys(detail).length > 0 ? (
        <pre
          style={{
            background: UI_COLORS.codeBg,
            color: UI_COLORS.codeText,
            borderRadius: 4,
            padding: 8,
            margin: "4px 0 0",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            fontSize: "85%",
          }}
        >
          {JSON.stringify(detail, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}

function ApproveRelease({
  release,
  plan,
  onApproved,
}: {
  release: ReleaseRecord;
  plan: Record<string, unknown>;
  onApproved: () => Promise<void>;
}) {
  const ids = useId();
  const [consumer, setConsumer] = useState("");
  const [reason, setReason] = useState("");
  const [expires, setExpires] = useState(4 * 3600);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  const consumerValid = isValidUUID(consumer.trim());
  const ready = consumerValid && reason.trim().length > 0 && !busy;

  async function approve() {
    setBusy(true);
    setError("");
    try {
      // The plan shown on this page must hash to the hash being signed (the
      // hub checks the same against its stored plan).
      if (releasePlanSha256(plan) !== release.plan_sha256) {
        throw Error(
          "The plan shown here does not match its hash. Reload the page and review it again.",
        );
      }
      const completed = await runFreshAuthAction(async () => {
        await hub().approve({
          number: release.number,
          // exactly the hash shown on this page
          plan_sha256: release.plan_sha256,
          consumer_account_id: consumer.trim().toLowerCase(),
          reason: reason.trim(),
          expires_in_seconds: expires,
        });
      });
      if (completed) {
        await onApproved();
      }
    } catch (err) {
      setError(
        errorCode(err) === "two_factor_required"
          ? "Approving a release needs two-factor authentication. Enable it in your account's security settings, then try again."
          : errorText(err),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={`${ids}-title`}>
      <Title level={4} id={`${ids}-title`}>
        Approve this release
      </Title>
      <Paragraph>
        You are approving plan{" "}
        <Text code style={{ wordBreak: "break-all" }}>
          {release.plan_sha256}
        </Text>{" "}
        for site {release.site}. The approval can be used once, by the runner
        account below, before it expires. You will be asked to confirm your
        identity with your second factor if you have not done so recently.
      </Paragraph>
      <Space orientation="vertical" style={{ width: "100%", maxWidth: 560 }}>
        <label htmlFor={`${ids}-consumer`}>Runner account ID</label>
        <Input
          id={`${ids}-consumer`}
          value={consumer}
          onChange={(e) => setConsumer(e.target.value)}
          aria-invalid={consumer.length > 0 && !consumerValid}
          aria-describedby={`${ids}-consumer-help`}
          autoComplete="off"
        />
        <Text type="secondary" id={`${ids}-consumer-help`}>
          The only account that may use this approval: the account the release
          runner signs in as.
        </Text>
        <label htmlFor={`${ids}-reason`}>Reason</label>
        <Input.TextArea
          id={`${ids}-reason`}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          autoSize={{ minRows: 2, maxRows: 6 }}
          maxLength={2000}
        />
        <label htmlFor={`${ids}-expires`}>Expires after</label>
        <Select
          id={`${ids}-expires`}
          value={expires}
          onChange={setExpires}
          options={EXPIRY_OPTIONS}
          style={{ maxWidth: 200 }}
        />
        <Button
          type="primary"
          disabled={!ready}
          loading={busy}
          onClick={approve}
        >
          Approve release {release.number}
        </Button>
        <div aria-live="polite">
          {error ? (
            <Alert
              type="error"
              showIcon
              title="Approval failed"
              description={error}
            />
          ) : null}
        </div>
      </Space>
      <FreshAuthModal {...freshAuthModalProps} />
    </section>
  );
}

function ReviewVerdictForm({
  number,
  onRecorded,
}: {
  number: number;
  onRecorded: () => Promise<void>;
}) {
  const ids = useId();
  const [verdict, setVerdict] = useState<ReleaseReviewVerdict | undefined>();
  const [reviewer, setReviewer] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function record() {
    if (verdict == null) return;
    setBusy(true);
    setError("");
    try {
      await hub().appendEvent({
        number,
        kind: "review_verdict",
        detail: {
          verdict,
          ...(reviewer.trim() ? { reviewer: reviewer.trim() } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      setNote("");
      await onRecorded();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby={`${ids}-title`}>
      <Title level={4} id={`${ids}-title`}>
        Record a review verdict
      </Title>
      <Paragraph type="secondary">
        A verdict is added to the timeline. It does not change the release's
        status.
      </Paragraph>
      <Space orientation="vertical" style={{ width: "100%", maxWidth: 560 }}>
        <label htmlFor={`${ids}-verdict`}>Verdict</label>
        <Select
          id={`${ids}-verdict`}
          value={verdict}
          onChange={setVerdict}
          placeholder="Choose a verdict"
          options={VERDICTS.map((v) => ({ value: v, label: v }))}
          style={{ maxWidth: 200 }}
        />
        <label htmlFor={`${ids}-reviewer`}>Reviewer</label>
        <Input
          id={`${ids}-reviewer`}
          value={reviewer}
          onChange={(e) => setReviewer(e.target.value)}
          maxLength={100}
          autoComplete="off"
        />
        <label htmlFor={`${ids}-note`}>Note</label>
        <Input.TextArea
          id={`${ids}-note`}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          autoSize={{ minRows: 2, maxRows: 8 }}
          maxLength={4000}
        />
        <Button
          disabled={verdict == null || busy}
          loading={busy}
          onClick={record}
        >
          Record verdict
        </Button>
        <div aria-live="polite">
          {error ? (
            <Alert
              type="error"
              showIcon
              title="Recording the verdict failed"
              description={error}
            />
          ) : null}
        </div>
      </Space>
    </section>
  );
}
