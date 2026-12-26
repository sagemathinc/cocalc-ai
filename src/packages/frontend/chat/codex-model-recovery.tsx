import { Alert, Button, Space } from "antd";
import { useEffect, useRef, useState } from "react";
import type { CodexModelCapabilityInfo } from "@cocalc/conat/hub/api/system";
import {
  discoverAccountCodexModels,
  preferredAvailableCodexModel,
} from "./codex-model-discovery";
import {
  CODEX_SUBSCRIPTION_SELECTION_EVENT,
  readCodexSubscriptionSelection,
} from "./codex-subscription-selection";
import { fetchCodexPaymentSourceForSubmit } from "./use-codex-payment-source";

/** The ChatGPT subscription chosen for this chat; undefined = the default. */
function useChosenSubscription(target?: {
  accountId?: string;
  projectId: string;
  threadKey: string;
}): string | undefined {
  const { accountId, projectId, threadKey } = target ?? {};
  const read = () =>
    threadKey
      ? readCodexSubscriptionSelection({ accountId, projectId, threadKey })
      : undefined;
  const [chosen, setChosen] = useState(read);
  useEffect(() => {
    const update = () => setChosen(read());
    update();
    window.addEventListener(CODEX_SUBSCRIPTION_SELECTION_EVENT, update);
    return () =>
      window.removeEventListener(CODEX_SUBSCRIPTION_SELECTION_EVENT, update);
  }, [accountId, projectId, threadKey]);
  return chosen;
}

// The models of the subscription this chat uses: another one, for example the
// account's default, may offer others, or be gone.
async function discoverModels(projectId: string, credentialId?: string) {
  const paymentSource = credentialId
    ? await fetchCodexPaymentSourceForSubmit({
        projectId,
        preference: "subscription",
        credentialId,
      })
    : undefined;
  return await discoverAccountCodexModels(projectId, paymentSource, true);
}

export function CodexModelRecovery({
  projectId,
  failedModel,
  details,
  subscriptionTarget,
  onRetry,
}: {
  projectId: string;
  failedModel: string;
  details: string;
  /** Set if this chat is paid by a ChatGPT subscription chosen for it. */
  subscriptionTarget?: { accountId?: string; threadKey: string };
  onRetry: (model: string) => Promise<void>;
}) {
  const credentialId = useChosenSubscription(
    subscriptionTarget && { ...subscriptionTarget, projectId },
  );
  const [models, setModels] = useState<CodexModelCapabilityInfo[]>();
  const [selected, setSelected] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setModels(undefined);
    setSelected(undefined);
    setError("");
    void discoverModels(projectId, credentialId)
      .then((catalog) => {
        if (cancelled) return;
        setModels(catalog?.filter(({ model }) => model !== failedModel));
        setSelected(
          preferredAvailableCodexModel(catalog, undefined, failedModel)?.model,
        );
      })
      .catch(() => {
        if (!cancelled)
          setError(
            "We couldn't check your available models. Please try checking again.",
          );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, credentialId, failedModel, refresh]);
  const chosen = models?.find(({ model }) => model === selected);
  async function retry() {
    if (!chosen || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      await onRetry(chosen.model);
    } catch {
      setError(
        "We couldn't retry this request. Please check the conversation's model settings and try again.",
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  return (
    <Alert
      type="info"
      showIcon
      title="Let's use a model available with your account."
      description={
        <Space orientation="vertical" style={{ width: "100%" }}>
          <div>
            {failedModel} isn't available with your connected ChatGPT account.
            Your original request is ready to retry.
          </div>
          <div role="status" aria-live="polite">
            {loading
              ? "Finding an available model..."
              : error ||
                (!chosen
                  ? "No alternative model was found. Check your Agent model settings or refresh the list."
                  : "This uses your ChatGPT plan, not an API key. Model-specific reasoning and speed settings will reset.")}
          </div>
          {chosen ? (
            <>
              <label>
                Available model{" "}
                <select
                  value={selected}
                  disabled={busy}
                  onChange={(e) => setSelected(e.target.value)}
                  style={{ maxWidth: "100%" }}
                >
                  {models?.map(({ model, displayName }) => (
                    <option key={model} value={model}>
                      {displayName || model}
                    </option>
                  ))}
                </select>
              </label>
              <Button
                type="primary"
                loading={busy}
                onClick={() => void retry()}
                style={{ whiteSpace: "normal", height: "auto" }}
              >
                Use {chosen.displayName || chosen.model} and retry
              </Button>
            </>
          ) : (
            <Button disabled={loading} onClick={() => setRefresh((n) => n + 1)}>
              Check available models again
            </Button>
          )}
          <details>
            <summary>Technical details</summary>
            <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {details}
            </pre>
          </details>
        </Space>
      }
    />
  );
}
