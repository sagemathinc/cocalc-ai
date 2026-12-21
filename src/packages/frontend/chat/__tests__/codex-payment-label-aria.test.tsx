/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/** @jest-environment jsdom */

// The composer's payment button, desktop and mobile: its visible label and
// accessible name come from the real payment-source helpers, so they never
// promise CoCalc Membership funding that the site and membership do not
// provide (site-funded Codex off), and still show it when they do.

import { render, screen } from "@testing-library/react";
import { CodexConfigButton } from "../codex";

const getCodexUsageStatus = jest.fn();
const getCodexPaymentSource = jest.fn();
let mockAccountId: string | undefined;
let projectToolsVersion = "tools-v1";
let mockWatchedFormValues: Record<string, unknown> = {};
let mockModelSelectOnChange: ((value: string) => void) | undefined;
const stableForm = {
  resetFields: jest.fn(),
  setFieldsValue: jest.fn(),
  getFieldsValue: jest.fn(() => ({})),
};

jest.mock("antd", () => {
  const React = require("react");
  const Radio = ({ children }: any) => <label>{children}</label>;
  Radio.Group = ({ children }: any) => <div>{children}</div>;
  Radio.Button = ({ children }: any) => <button>{children}</button>;
  return {
    __esModule: true,
    Alert: ({ children, description, title }: any) => (
      <div>
        {title}
        {description}
        {children}
      </div>
    ),
    Button: ({ children, onClick, "aria-label": ariaLabel }: any) => (
      <button onClick={onClick} aria-label={ariaLabel}>
        {children}
      </button>
    ),
    Collapse: ({ items }: any) => (
      <div>
        {items?.map((item: any) => (
          <div key={item.key}>{item.label}</div>
        ))}
      </div>
    ),
    Divider: () => <div />,
    Dropdown: ({ children, menu, onOpenChange }: any) => {
      const [open, setOpen] = React.useState(false);
      const child = React.Children.only(children);
      return (
        <span>
          {React.cloneElement(child, {
            onClick: (event: any) => {
              child.props.onClick?.(event);
              const nextOpen = !open;
              onOpenChange?.(nextOpen);
              setOpen(nextOpen);
            },
          })}
          {open ? (
            <div role="menu">
              {menu?.items?.map((item: any) => (
                <button
                  key={item.key}
                  disabled={item.disabled}
                  onClick={(event) => {
                    menu?.onClick?.({ domEvent: event, key: item.key });
                    setOpen(false);
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}
        </span>
      );
    },
    Input: ({ allowClear: _allowClear, onPressEnter, ...props }: any) => (
      <input
        {...props}
        onKeyDown={(event) => {
          if (event.key === "Enter") onPressEnter?.();
        }}
      />
    ),
    Modal: jest.requireActual("antd").Modal,
    Popover: ({ children, content }: any) => {
      const [open, setOpen] = React.useState(false);
      const child = React.Children.only(children);
      return (
        <span>
          {React.cloneElement(child, {
            onClick: (event: any) => {
              child.props.onClick?.(event);
              setOpen(!open);
            },
          })}
          {open ? <div role="dialog">{content}</div> : null}
        </span>
      );
    },
    Progress: ({ "aria-label": ariaLabel }: any) => (
      <div aria-label={ariaLabel} />
    ),
    Radio,
    Select: ({
      onChange,
      options,
      placeholder,
      value,
      "aria-label": ariaLabel,
    }: any) => {
      if (placeholder === "e.g., gpt-5.6-sol") {
        mockModelSelectOnChange = onChange;
      }
      return ariaLabel ? (
        <select
          aria-label={ariaLabel}
          value={String(value ?? "")}
          onChange={(event) => onChange?.(event.target.value)}
        >
          {options?.map((option: any) => (
            <option
              key={option.value}
              value={option.value}
              disabled={option.disabled}
            >
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <div>{String(value ?? "")}</div>
      );
    },
    Space: Object.assign(({ children }: any) => <div>{children}</div>, {
      Compact: ({ children }: any) => <div>{children}</div>,
    }),
    Tag: ({ children }: any) => <span>{children}</span>,
    Tooltip: ({ children }: any) => <div>{children}</div>,
    Typography: {
      Text: ({ children }: any) => <span>{children}</span>,
    },
    Form: Object.assign(({ children }: any) => <div>{children}</div>, {
      useForm: () => [stableForm],
      useWatch: (name: string) => mockWatchedFormValues[name],
      Item: ({ children, label }: any) => (
        <div>
          {label}
          {children}
        </div>
      ),
    }),
  };
});

jest.mock("@cocalc/frontend/app-framework", () => {
  const React = require("react");
  const { TypedMap, createTypedMap } = require("@cocalc/util/redux/TypedMap");
  return {
    React,
    useEffect: React.useEffect,
    useMemo: React.useMemo,
    useState: React.useState,
    useAccountOtherSetting: () => undefined,
    useProjectMapField: () => projectToolsVersion,
    useTypedRedux: (store: string, key: string) =>
      store === "account" && key === "account_id" ? mockAccountId : undefined,
    TypedMap,
    createTypedMap,
  };
});

jest.mock("@cocalc/frontend/lite", () => ({
  lite: false,
}));

jest.mock("@cocalc/frontend/project/directory-selector", () => () => (
  <div>directory selector</div>
));

jest.mock("@cocalc/frontend/components/time-ago", () => ({
  TimeAgo: () => <span>later</span>,
}));

jest.mock("@cocalc/frontend/account/codex-credentials-panel", () => ({
  CodexCredentialsPanel: () => null,
  CodexUsageMeters: ({ compact, status, stale, updating }: any) => (
    <div>
      {compact ? "compact usage meters" : "usage meters"}
      {status?.available ? " usage loaded" : ""}
      {stale ? " stale" : ""}
      {updating ? " updating" : ""}
    </div>
  ),
}));

jest.mock("@cocalc/frontend/account/lite-ai-settings", () => () => null);

// The actual field's keyboard, popover, and Form binding have separate coverage.
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        projects: {
          getCodexUsageStatus: (...args: any[]) => getCodexUsageStatus(...args),
        },
        system: {
          getCodexPaymentSource: (...args: any[]) =>
            getCodexPaymentSource(...args),
          getCodexUsageStatus: (...args: any[]) => getCodexUsageStatus(...args),
        },
      },
    },
  },
}));

describe("CodexConfigButton payment label and accessible name", () => {
  const getComputedStyle = window.getComputedStyle;
  beforeAll(() => {
    // JSDOM cannot measure the scrollbar pseudo-element used by real Modals.
    jest
      .spyOn(window, "getComputedStyle")
      .mockImplementation((element) => getComputedStyle(element));
  });
  afterAll(() => {
    jest.mocked(window.getComputedStyle).mockRestore();
  });
  beforeEach(() => {
    jest.requireMock("@cocalc/frontend/lite").lite = false;
    mockAccountId = undefined;
    getCodexPaymentSource.mockReset();
    stableForm.resetFields.mockClear();
    stableForm.setFieldsValue.mockClear();
    stableForm.getFieldsValue.mockClear();
    stableForm.getFieldsValue.mockReturnValue({});
    mockWatchedFormValues = {};
    mockModelSelectOnChange = undefined;
    getCodexUsageStatus.mockReset();
    getCodexUsageStatus.mockResolvedValue({ available: true });
    projectToolsVersion = "tools-v1";
    window.localStorage.clear();
  });

  for (const compact of ["composer", "mobile-composer"] as const) {
    it.each([
      ["none", false, "Unconfigured"],
      ["account-api-key", false, "API Key"],
      ["site-api-key", false, "Unconfigured"],
      ["site-api-key", true, "Membership"],
    ] as const)(
      compact + ": source %s, site-funded Codex on=%s",
      (source, on, label) => {
        const actions = {
          getCodexConfig: jest.fn(() => undefined),
          setCodexConfig: jest.fn(),
        } as any;
        render(
          <CodexConfigButton
            compact={compact}
            threadKey="thread-1"
            chatPath="foo.chat"
            projectId="project-1"
            threadConfig={{
              model: "gpt-6-sol",
              reasoning: "medium",
              paymentSource: "auto",
            }}
            paymentSource={
              {
                source,
                preference: "auto",
                hasSiteApiKey: source !== "none",
                hasAccountApiKey: source === "account-api-key",
                hasSubscription: false,
                hasProjectApiKey: false,
                sharedHomeMode: "disabled",
                ...(source === "none"
                  ? {}
                  : {
                      siteFundedCodex: { enabled: on },
                      siteAiUsageLimitPositive: true,
                    }),
              } as any
            }
            actions={actions}
          />,
        );
        const btn = screen.getByRole("button", {
          name:
            compact === "composer"
              ? /^Change payment source/
              : /^Agent settings:/,
        });
        expect(btn.getAttribute("aria-label")).toMatch(new RegExp(label + "$"));
        expect(btn.textContent).toContain(label);
      },
    );
  }
});
