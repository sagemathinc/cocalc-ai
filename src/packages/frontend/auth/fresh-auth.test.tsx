/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";

import { postAuthApi, startGoogleFreshAuth } from "@cocalc/frontend/auth/api";
import { getControlPlaneOrigin } from "@cocalc/frontend/control-plane-origin";

import { FreshAuthModal, useFreshAuthAction } from "./fresh-auth";

jest.mock("antd", () => {
  const Input: any = ({
    onChange,
    onPressEnter: _onPressEnter,
    ...props
  }: any) => <input {...props} onChange={onChange} />;
  Input.Password = ({
    onChange,
    onPressEnter: _onPressEnter,
    ...props
  }: any) => <input {...props} onChange={onChange} type="password" />;

  return {
    Alert: ({ description, message }: any) => (
      <section>
        {message}
        {description}
      </section>
    ),
    Button: ({ block: _block, children, onClick, ...props }: any) => (
      <button onClick={onClick} type="button" {...props}>
        {children}
      </button>
    ),
    Checkbox: ({ children, checked, disabled, onChange }: any) => (
      <label>
        <input
          checked={checked}
          disabled={disabled}
          onChange={(event: any) => onChange?.(event)}
          type="checkbox"
        />
        {children}
      </label>
    ),
    Input,
    Modal: ({
      children,
      okButtonProps,
      okText,
      onCancel,
      onOk,
      open,
      title,
      zIndex,
    }: any) =>
      open ? (
        <section data-testid="antd-modal" data-z-index={zIndex}>
          <h1>{title}</h1>
          {children}
          <button onClick={onCancel} type="button">
            Cancel
          </button>
          <button
            disabled={okButtonProps?.disabled}
            onClick={onOk}
            type="button"
          >
            {okText}
          </button>
        </section>
      ) : null,
    Radio: {
      Button: ({ children }: { children?: ReactNode }) => <>{children}</>,
      Group: ({ children, disabled, onChange, options, value }: any) => (
        <>
          {children}
          {(options ?? []).map((option: any) => (
            <label key={option.value}>
              <input
                checked={value === option.value}
                disabled={disabled}
                name="fresh-auth-duration"
                onChange={() => onChange?.({ target: { value: option.value } })}
                type="radio"
              />
              {option.label}
            </label>
          ))}
        </>
      ),
    },
    Space: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  };
});

jest.mock("@cocalc/frontend/auth/api", () => ({
  postAuthApi: jest.fn(),
  startGoogleFreshAuth: jest.fn(),
}));

jest.mock("@cocalc/frontend/control-plane-origin", () => ({
  getControlPlaneOrigin: jest.fn(),
}));

jest.mock("@cocalc/frontend/auth/passkeys", () => ({
  freshAuthWithPasskey: jest.fn(),
}));

function enterCurrentPassword() {
  fireEvent.change(screen.getByPlaceholderText("Enter your current password"), {
    target: { value: "current-password" },
  });
}

describe("FreshAuthModal", () => {
  beforeEach(() => {
    jest.mocked(postAuthApi).mockReset();
    jest.mocked(startGoogleFreshAuth).mockReset();
    jest.mocked(getControlPlaneOrigin).mockReset();
    jest.mocked(getControlPlaneOrigin).mockReturnValue(undefined);
  });

  it("does not call onCancel after successful verification", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          email_address: "user@example.com",
        };
      }
      if (endpoint === "auth/fresh-auth") {
        return {};
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const onCancel = jest.fn();
    const onSuccess = jest.fn(async () => undefined);

    render(<FreshAuthModal open onCancel={onCancel} onSuccess={onSuccess} />);

    await waitFor(() => {
      expect(
        screen.getByPlaceholderText("Enter your current password"),
      ).toBeTruthy();
    });
    enterCurrentPassword();
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "Verify" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("uses the control-plane origin for fresh-auth calls by default", async () => {
    jest
      .mocked(getControlPlaneOrigin)
      .mockReturnValue("https://bay-2-lite.example.com");
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          email_address: "user@example.com",
        };
      }
      if (endpoint === "auth/fresh-auth") {
        return {};
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    render(
      <FreshAuthModal
        open
        onCancel={jest.fn()}
        onSuccess={jest.fn(async () => undefined)}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByPlaceholderText("Enter your current password"),
      ).toBeTruthy();
    });
    enterCurrentPassword();
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "Verify" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(postAuthApi).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: "auth/fresh-auth",
          origin: "https://bay-2-lite.example.com",
        }),
      );
    });
    expect(postAuthApi).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "auth/fresh-auth-status",
        origin: "https://bay-2-lite.example.com",
      }),
    );
  });

  it("sends the chosen duration, up to 72 hours, with an authenticator code", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: true,
          methods: ["totp"],
          email_address: "user@example.com",
        };
      }
      if (endpoint === "auth/fresh-auth") {
        return {};
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });

    render(
      <FreshAuthModal
        open
        onCancel={jest.fn()}
        onSuccess={jest.fn(async () => undefined)}
      />,
    );

    await waitFor(() => {
      expect(screen.getByPlaceholderText("123456")).toBeTruthy();
    });
    fireEvent.change(screen.getByPlaceholderText("123456"), {
      target: { value: "123456" },
    });
    await waitFor(() => {
      expect(
        (screen.getByLabelText("72 hours") as HTMLInputElement).disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByLabelText("72 hours"));
    expect(
      screen.getByText(/We email you when a verification longer/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(postAuthApi).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: "auth/fresh-auth",
          body: expect.objectContaining({
            method: "totp",
            code: "123456",
            duration: "72h",
          }),
        }),
      );
    });
  });

  it("keeps a longer duration chosen before or while typing the authenticator code", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: true,
          methods: ["totp"],
          email_address: "user@example.com",
        };
      }
      if (endpoint === "auth/fresh-auth") {
        return {};
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    render(
      <FreshAuthModal
        open
        onCancel={jest.fn()}
        onSuccess={jest.fn(async () => undefined)}
      />,
    );
    await waitFor(() => {
      expect(screen.getByPlaceholderText("123456")).toBeTruthy();
    });
    fireEvent.click(screen.getByLabelText("8 hours"));
    // typed one digit at a time: a partial code is not a recovery code
    const input = screen.getByPlaceholderText("123456");
    for (const value of ["4", "47", "472", "4729", "47291", "472913"]) {
      fireEvent.change(input, { target: { value } });
      expect(
        (screen.getByLabelText("8 hours") as HTMLInputElement).checked,
      ).toBe(true);
      expect(
        (screen.getByLabelText("8 hours") as HTMLInputElement).disabled,
      ).toBe(false);
    }
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => {
      expect(postAuthApi).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: "auth/fresh-auth",
          body: expect.objectContaining({
            method: "totp",
            code: "472913",
            // 8 hours
            duration: "extended",
          }),
        }),
      );
    });
  });

  it("(control) a recovery code still allows only the default duration", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: true,
          methods: ["totp"],
          email_address: "user@example.com",
        };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    render(
      <FreshAuthModal
        open
        onCancel={jest.fn()}
        onSuccess={jest.fn(async () => undefined)}
      />,
    );
    await waitFor(() => {
      expect(screen.getByPlaceholderText("123456")).toBeTruthy();
    });
    fireEvent.change(screen.getByPlaceholderText("123456"), {
      target: { value: "abcd-efgh-1234" },
    });
    await waitFor(() => {
      expect(
        (screen.getByLabelText("8 hours") as HTMLInputElement).disabled,
      ).toBe(true);
    });
  });

  it("does not carry a longer duration over to the next opening", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return { mode: "account", enabled: true, methods: ["totp"] };
      }
      return {};
    });
    const props = {
      onCancel: jest.fn(),
      onSuccess: jest.fn(async () => undefined),
    };
    const { rerender } = render(<FreshAuthModal open {...props} />);
    await waitFor(() => {
      expect(screen.getByPlaceholderText("123456")).toBeTruthy();
    });
    fireEvent.click(screen.getByLabelText("72 hours"));
    expect(
      (screen.getByLabelText("72 hours") as HTMLInputElement).checked,
    ).toBe(true);
    rerender(<FreshAuthModal open={false} {...props} />);
    rerender(<FreshAuthModal open {...props} />);
    await waitFor(() => {
      expect(screen.getByPlaceholderText("123456")).toBeTruthy();
    });
    expect(
      (screen.getByLabelText("15 minutes") as HTMLInputElement).checked,
    ).toBe(true);
    expect(
      (screen.getByLabelText("72 hours") as HTMLInputElement).checked,
    ).toBe(false);
  });

  it("starts on the duration a CLI asked for", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return { mode: "account", enabled: true, methods: ["totp"] };
      }
      return {};
    });

    render(
      <FreshAuthModal
        defaultDuration="24h"
        open
        onCancel={jest.fn()}
        onSuccess={jest.fn(async () => undefined)}
      />,
    );

    await waitFor(() => {
      expect(screen.getByPlaceholderText("123456")).toBeTruthy();
    });
    fireEvent.change(screen.getByPlaceholderText("123456"), {
      target: { value: "123456" },
    });
    await waitFor(() => {
      expect(
        (screen.getByLabelText("24 hours") as HTMLInputElement).checked,
      ).toBe(true);
    });
  });

  it("approves a passwordless account by email", async () => {
    const challenge = {
      challenge_id: "11111111-1111-4111-8111-111111111111",
      purpose: "email_fresh_auth",
      state: "pending",
      masked_email: "us…@example.com",
      resend_available_at: "2026-07-29T01:00:30.000Z",
    };
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          has_password: false,
          email_address: "user@example.com",
        };
      }
      if (endpoint === "auth/email/fresh-start") {
        return challenge;
      }
      if (endpoint === "auth/email/fresh-redeem-code") {
        return { ...challenge, state: "email_proved" };
      }
      if (endpoint === "auth/email/fresh-finalize") {
        return { ok: true };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const onSuccess = jest.fn(async () => undefined);

    render(<FreshAuthModal open onCancel={jest.fn()} onSuccess={onSuccess} />);

    const sendButton = await screen.findByRole("button", {
      name: "Email me a code",
    });
    fireEvent.click(sendButton);
    const input = await screen.findByLabelText("Six-digit email approval code");
    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(postAuthApi).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: "auth/email/fresh-finalize",
        body: {
          challenge_id: "11111111-1111-4111-8111-111111111111",
        },
      }),
    );
    expect(
      screen.queryByPlaceholderText("Enter your current password"),
    ).toBeNull();
  });

  it("renders above ordinary confirmation modals", async () => {
    jest
      .mocked(postAuthApi)
      .mockReturnValue(new Promise(() => undefined) as any);

    render(
      <FreshAuthModal
        open
        onCancel={jest.fn()}
        onSuccess={jest.fn(async () => undefined)}
      />,
    );

    expect(screen.getByTestId("antd-modal").dataset.zIndex).toBe("3000");
  });

  it("lets passwordless Google-linked accounts verify with Google", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          has_password: false,
          sso_methods: [{ provider: "google", display: "Google" }],
          email_address: "user@example.com",
        };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    jest.mocked(startGoogleFreshAuth).mockResolvedValue({
      url: "https://accounts.google.com/o/oauth2/v2/auth?state=state",
    });
    const open = jest.spyOn(window, "open").mockReturnValue({} as any);
    const onSuccess = jest.fn(async () => undefined);

    render(<FreshAuthModal open onCancel={jest.fn()} onSuccess={onSuccess} />);

    await waitFor(() => {
      expect(screen.getByText("Verify with Google")).toBeTruthy();
    });
    expect(
      screen.queryByPlaceholderText("Enter your current password"),
    ).toBeNull();
    fireEvent.click(screen.getByText("Verify with Google"));

    await waitFor(() => {
      expect(startGoogleFreshAuth).toHaveBeenCalledWith({
        duration: "default",
        origin: undefined,
      });
    });
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "cocalc:google-fresh-auth", ok: true },
      }),
    );
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalledTimes(1);
    });
    expect(open).toHaveBeenCalledWith(
      "https://accounts.google.com/o/oauth2/v2/auth?state=state",
      "cocalc-google-fresh-auth",
      "popup,width=520,height=700",
    );
    open.mockRestore();
  });

  it("for a second-factor action without 2FA, says to enable 2FA and offers nothing that can't confirm it", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          has_password: false,
          sso_methods: [{ provider: "google", display: "Google" }],
          email_address: "user@example.com",
        };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    render(
      <FreshAuthModal
        open
        secondFactorOnly
        onCancel={jest.fn()}
        onSuccess={jest.fn(async () => undefined)}
      />,
    );
    await waitFor(() => {
      expect(
        screen.getByText(/Enable an authenticator app or a passkey/),
      ).toBeTruthy();
    });
    expect(screen.queryByText("Verify with Google")).toBeNull();
    expect(screen.queryByPlaceholderText("Signed-in account email")).toBeNull();
    expect(
      (
        screen.getByRole("button", {
          name: /Verify|Email me a code/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("for a second-factor action with 2FA, doesn't offer Google", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: true,
          methods: ["totp"],
          has_password: true,
          sso_methods: [{ provider: "google", display: "Google" }],
          email_address: "user@example.com",
        };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    render(
      <FreshAuthModal
        open
        secondFactorOnly
        onCancel={jest.fn()}
        onSuccess={jest.fn(async () => undefined)}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("Second factor")).toBeTruthy();
    });
    expect(screen.queryByText("Verify with Google")).toBeNull();
  });
});

function FreshAuthActionHarness({ action }: { action: () => Promise<void> }) {
  const [callerError, setCallerError] = useState("");
  const [running, setRunning] = useState(false);
  const [completed, setCompleted] = useState(false);
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  return (
    <>
      <button
        onClick={async () => {
          try {
            setRunning(true);
            const result = await runFreshAuthAction(action);
            setCompleted(result);
          } catch (err) {
            setCallerError(`Initial caller handled ${err}`);
          } finally {
            setRunning(false);
          }
        }}
        type="button"
      >
        Run protected action
      </button>
      {running ? <div>Protected action running</div> : null}
      {completed ? <div>Protected action completed</div> : null}
      {callerError ? <div>{callerError}</div> : undefined}
      <FreshAuthModal {...freshAuthModalProps} />
    </>
  );
}

function ConcurrentFreshAuthActionHarness({
  actions,
}: {
  actions: Array<() => Promise<void>>;
}) {
  const [completed, setCompleted] = useState(false);
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  return (
    <>
      <button
        onClick={async () => {
          const results = await Promise.all(
            actions.map((action) => runFreshAuthAction(action)),
          );
          setCompleted(results.every(Boolean));
        }}
        type="button"
      >
        Run concurrent actions
      </button>
      {completed ? <div>All actions completed</div> : null}
      <FreshAuthModal {...freshAuthModalProps} />
    </>
  );
}

describe("useFreshAuthAction", () => {
  beforeEach(() => {
    jest.mocked(postAuthApi).mockReset();
    jest.mocked(startGoogleFreshAuth).mockReset();
    jest.mocked(getControlPlaneOrigin).mockReset();
    jest.mocked(getControlPlaneOrigin).mockReturnValue(undefined);
  });

  it("keeps the action promise pending through fresh auth and retry failure", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          email_address: "user@example.com",
        };
      }
      if (endpoint === "auth/fresh-auth") {
        return {};
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const freshAuthError: any = new Error("fresh auth is required");
    freshAuthError.code = "fresh_auth_required";
    const retryError = new Error("payment retry failed");
    let rejectRetry: (err: Error) => void = () => undefined;
    const retryPromise = new Promise<void>((_, reject) => {
      rejectRetry = reject;
    });
    const action = jest.fn(async () => {
      if (action.mock.calls.length === 1) {
        throw freshAuthError;
      }
      await retryPromise;
    });

    render(<FreshAuthActionHarness action={action} />);

    fireEvent.click(screen.getByText("Run protected action"));

    expect(screen.getByText("Protected action running")).toBeTruthy();
    await waitFor(() => {
      expect(
        screen.getByPlaceholderText("Enter your current password"),
      ).toBeTruthy();
    });
    enterCurrentPassword();
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "Verify" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(screen.getByText("Protected action running")).toBeTruthy();
    });
    await waitFor(() => {
      expect(action).toHaveBeenCalledTimes(2);
    });
    rejectRetry(retryError);
    await waitFor(() => {
      expect(
        screen.getByText("Initial caller handled Error: payment retry failed"),
      ).toBeTruthy();
    });
    expect(screen.queryByText("Protected action running")).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Confirm security action" }),
    ).toBeNull();
  });

  it("retries every concurrent action after one fresh-auth confirmation", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          email_address: "user@example.com",
        };
      }
      if (endpoint === "auth/fresh-auth") {
        return {};
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const freshAuthError: any = new Error("fresh auth is required");
    freshAuthError.code = "fresh_auth_required";
    const first = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(freshAuthError)
      .mockResolvedValue(undefined);
    const second = jest
      .fn<Promise<void>, []>()
      .mockRejectedValueOnce(freshAuthError)
      .mockResolvedValue(undefined);

    render(<ConcurrentFreshAuthActionHarness actions={[first, second]} />);
    fireEvent.click(screen.getByText("Run concurrent actions"));

    await waitFor(() => {
      expect(
        screen.getByPlaceholderText("Enter your current password"),
      ).toBeTruthy();
    });
    enterCurrentPassword();
    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "Verify" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => {
      expect(screen.getByText("All actions completed")).toBeTruthy();
    });
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it("resolves false when fresh auth is canceled", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          email_address: "user@example.com",
        };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const freshAuthError: any = new Error("fresh auth is required");
    freshAuthError.code = "fresh_auth_required";
    const action = jest.fn(async () => {
      throw freshAuthError;
    });

    render(<FreshAuthActionHarness action={action} />);

    fireEvent.click(screen.getByText("Run protected action"));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(screen.queryByText("Protected action running")).toBeNull();
    });
    expect(screen.queryByText("Protected action completed")).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });
  it("asks for a second factor when the action needs one, even after another verification", async () => {
    jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
      if (endpoint === "auth/fresh-auth-status") {
        return {
          mode: "account",
          enabled: false,
          has_password: false,
          sso_methods: [{ provider: "google", display: "Google" }],
          email_address: "user@example.com",
        };
      }
      throw new Error(`unexpected endpoint ${endpoint}`);
    });
    const action = jest.fn(async () => {
      throw Object.assign(
        new Error("two-factor authentication is required for this operation"),
        { code: "two_factor_required" },
      );
    });
    render(<FreshAuthActionHarness action={action} />);
    fireEvent.click(screen.getByText("Run protected action"));
    await waitFor(() => {
      expect(
        screen.getByText(/Enable an authenticator app or a passkey/),
      ).toBeTruthy();
    });
    expect(screen.queryByText("Verify with Google")).toBeNull();
  });
  describe("an action that needs a second factor", () => {
    function setup() {
      jest.mocked(postAuthApi).mockImplementation(async ({ endpoint }: any) => {
        if (endpoint === "auth/fresh-auth-status") {
          return {
            mode: "account",
            enabled: true,
            methods: ["totp"],
            has_password: true,
            sso_methods: [{ provider: "google", display: "Google" }],
            email_address: "user@example.com",
          };
        }
        if (endpoint === "auth/fresh-auth") {
          return {};
        }
        throw new Error(`unexpected endpoint ${endpoint}`);
      });
      jest.mocked(startGoogleFreshAuth).mockResolvedValue({
        url: "https://accounts.google.com/o/oauth2/v2/auth?state=state",
      });
      const freshAuthError = Object.assign(
        new Error("fresh auth is required"),
        {
          code: "fresh_auth_required",
        },
      );
      // what the server says after a fresh but non-second-factor verification
      const secondFactorError = Object.assign(
        new Error("recent two-factor verification is required"),
        { code: "fresh_auth_required" },
      );
      const action = jest.fn(async () => {
        const call = action.mock.calls.length;
        if (call === 1) throw freshAuthError;
        if (call === 2) throw secondFactorError;
      });
      return { action };
    }

    async function verifyWithGoogleThenGetSecondFactorDialog(action) {
      const open = jest.spyOn(window, "open").mockReturnValue({} as any);
      render(<FreshAuthActionHarness action={action} />);
      fireEvent.click(screen.getByText("Run protected action"));
      // the first dialog is the normal one, which offers Google
      await waitFor(() => {
        expect(screen.getByText("Verify with Google")).toBeTruthy();
      });
      fireEvent.click(screen.getByText("Verify with Google"));
      await waitFor(() => expect(startGoogleFreshAuth).toHaveBeenCalled());
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: { type: "cocalc:google-fresh-auth", ok: true },
        }),
      );
      // the retry needs a second factor: the dialog reopens without Google,
      // and the caller is still waiting
      await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
      await waitFor(() => {
        expect(screen.getByPlaceholderText("123456")).toBeTruthy();
      });
      expect(screen.queryByText("Verify with Google")).toBeNull();
      expect(screen.getByText("Protected action running")).toBeTruthy();
      expect(screen.queryByText("Protected action completed")).toBeNull();
      open.mockRestore();
    }

    it("reopens for a second factor after Google, and completes once verified", async () => {
      const { action } = setup();
      await verifyWithGoogleThenGetSecondFactorDialog(action);
      fireEvent.change(screen.getByPlaceholderText("123456"), {
        target: { value: "123456" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Verify" }));
      await waitFor(() => {
        expect(screen.getByText("Protected action completed")).toBeTruthy();
      });
      expect(action).toHaveBeenCalledTimes(3);
    });

    it("resolves as canceled when the second-factor dialog is canceled", async () => {
      const { action } = setup();
      await verifyWithGoogleThenGetSecondFactorDialog(action);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => {
        expect(screen.queryByText("Protected action running")).toBeNull();
      });
      expect(screen.queryByText("Protected action completed")).toBeNull();
      expect(action).toHaveBeenCalledTimes(2);
    });
  });
});
