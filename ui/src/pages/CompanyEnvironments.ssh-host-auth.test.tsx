// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CompanyEnvironments } from "./CompanyEnvironments";

/**
 * STUDIO-0179: an SSH environment saved before useHostAuth existed has no such
 * key, and that is a state of its own (an explicit false makes the agents
 * placed on it lose their saved conversation and moves their HOME). Editing
 * another field of the environment must leave the key unset, and must not add
 * any other: the session fingerprint hashes the stored configuration by key.
 */
const mockEnvironmentsApi = vi.hoisted(() => ({
  list: vi.fn(),
  capabilities: vi.fn(),
  secretRefs: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
}));

vi.mock("@/api/environments", () => ({ environmentsApi: mockEnvironmentsApi }));
vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    get: vi.fn(async () => ({ defaultEnvironmentId: null })),
    getExperimental: vi.fn(async () => ({ enableEnvironments: true })),
  },
}));
vi.mock("@/api/secrets", () => ({ secretsApi: { list: vi.fn(async () => []) } }));
vi.mock("@/hooks/useTailscaleConnections", () => ({ useTailscaleConnections: () => ({ data: [] }) }));
vi.mock("@/components/TailscaleSshMachine", () => ({ TailscaleSshMachine: () => null }));
vi.mock("@/components/environment-variables-editor", () => ({ EnvironmentVariablesEditor: () => null }));
vi.mock("@/context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ children, to }: { children?: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ environmentId: "env-ssh" }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function sshEnvironment(config: Record<string, unknown>) {
  return {
    id: "env-ssh",
    name: "Worker",
    description: null,
    driver: "ssh",
    status: "active",
    envVars: {},
    metadata: null,
    config: {
      host: "203.0.113.10",
      port: 22,
      username: "worker",
      remoteWorkspacePath: "/srv/work",
      privateKey: null,
      privateKeySecretRef: null,
      knownHosts: null,
      strictHostKeyChecking: true,
      ...config,
    },
  };
}

describe("CompanyEnvironments SSH authentication setting", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockEnvironmentsApi.capabilities.mockResolvedValue({ sandboxProviders: {} });
    mockEnvironmentsApi.secretRefs.mockResolvedValue({ refs: [] });
    mockEnvironmentsApi.update.mockImplementation(async (_id: string, body: object) => ({ id: "env-ssh", ...body }));
    mockEnvironmentsApi.create.mockImplementation(async (_companyId: string, body: object) => ({ id: "env-new", ...body }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function render(mode: "create" | "edit", config: Record<string, unknown> = {}) {
    mockEnvironmentsApi.list.mockResolvedValue(mode === "edit" ? [sshEnvironment(config)] : []);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <CompanyEnvironments mode={mode} />
          </TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(container.querySelector("[data-testid='environment-form-page']")).not.toBeNull();
      if (mode === "edit") expect(input("Name").value).toBe("Worker");
    });
  }

  function input(label: string) {
    const field = [...container.querySelectorAll("label")].find((node) => node.textContent?.trim() === label);
    const found = field?.closest("div")?.parentElement?.querySelector("input");
    if (!found) throw new Error(`No input for ${label}`);
    return found;
  }

  async function type(label: string, value: string) {
    const target = input(label);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(target, value);
      target.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function hostAuthToggle() {
    return container.querySelector<HTMLButtonElement>(
      "[aria-label='Use authentication configured on the remote machine']",
    )!;
  }

  async function click(target: HTMLElement) {
    await act(async () => target.click());
  }

  async function save(label: string) {
    const button = [...container.querySelectorAll("button")].find((node) => node.textContent === label);
    expect(button?.disabled).toBe(false);
    await click(button!);
  }

  it("leaves the setting unset when another field of an environment without it is saved", async () => {
    await render("edit");
    expect(hostAuthToggle().getAttribute("aria-checked")).toBe("false");
    await type("Name", "Renamed worker");
    await save("Save environment");
    expect(mockEnvironmentsApi.update).toHaveBeenCalledTimes(1);
    const body = mockEnvironmentsApi.update.mock.calls[0]![1];
    expect(body).toMatchObject({ name: "Renamed worker", driver: "ssh", config: { host: "203.0.113.10" } });
    expect(body.config).not.toHaveProperty("useHostAuth");
  });

  it.each([{}, { useHostAuth: false, network: "direct" }])("a rename leaves the stored configuration %j as it is", async (config) => {
    await render("edit", config);
    await type("Name", "Renamed worker");
    await save("Save environment");
    // The update route merges what it receives into the stored configuration.
    const stored = sshEnvironment(config).config;
    expect({ ...stored, ...mockEnvironmentsApi.update.mock.calls[0]![1].config }).toEqual(stored);
  });

  it("sends the explicit value once the setting is switched", async () => {
    await render("edit");
    await click(hostAuthToggle());
    expect(hostAuthToggle().getAttribute("aria-checked")).toBe("true");
    await save("Save environment");
    expect(mockEnvironmentsApi.update.mock.calls[0]![1].config.useHostAuth).toBe(true);
  });

  it.each([true, false])("keeps a stored %s when another field is saved", async (useHostAuth) => {
    await render("edit", { useHostAuth });
    expect(hostAuthToggle().getAttribute("aria-checked")).toBe(String(useHostAuth));
    await type("Name", "Renamed worker");
    await save("Save environment");
    expect(mockEnvironmentsApi.update.mock.calls[0]![1].config.useHostAuth).toBe(useHostAuth);
  });

  it.each([false, true])("creates a new environment with the setting unset unless it is switched (switched: %s)", async (switched) => {
    await render("create");
    expect(hostAuthToggle().getAttribute("aria-checked")).toBe("false");
    if (switched) await click(hostAuthToggle());
    await type("Name", "New worker");
    await type("Host", "203.0.113.11");
    await type("Username", "worker");
    await type("Remote workspace path", "/srv/work");
    await save("Create environment");
    const { config } = mockEnvironmentsApi.create.mock.calls[0]![1];
    expect(config).toMatchObject({ network: "direct" });
    if (switched) expect(config.useHostAuth).toBe(true);
    else expect(config).not.toHaveProperty("useHostAuth");
  });
});
