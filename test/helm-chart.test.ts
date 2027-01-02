import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const chart = join(root, "charts/node-red-flow-mcp");

function helmAvailable(): boolean {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function helm(args: string[]): string {
  return execFileSync("helm", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function expectHelmFailure(args: string[], pattern: RegExp): void {
  let failed = false;
  let output = "";
  try {
    helm(args);
  } catch (err) {
    failed = true;
    const e = err as { stderr?: string; stdout?: string; message: string };
    output = `${e.stderr ?? ""}${e.stdout ?? ""}${e.message}`;
  }
  expect(failed).toBe(true);
  expect(output).toMatch(pattern);
}

const MINIMAL_SETS = [
  "--set",
  "nodeRed.url=http://node-red.example.svc.cluster.local:1880",
  "--set",
  "mcpAuth.token=test-mcp-token",
];

describe.skipIf(!helmAvailable())("charts/node-red-flow-mcp Helm chart", () => {
  it("passes helm lint with valid minimal values", () => {
    const output = helm(["lint", chart, ...MINIMAL_SETS]);
    expect(output).toContain("0 chart(s) failed");
  });

  it("installs only this server with chart-managed secret, PVC, Recreate strategy and checksum", () => {
    const rendered = helm(["template", "alpha", chart, "--namespace", "apps", ...MINIMAL_SETS]);
    expect(rendered).toContain("kind: Deployment");
    expect(rendered).toContain("name: alpha-node-red-flow-mcp");
    expect(rendered).toContain("kind: PersistentVolumeClaim");
    expect(rendered).toContain("name: alpha-node-red-flow-mcp-data");
    expect(rendered).toContain("type: Recreate");
    expect(rendered).toContain("checksum/mcp-auth:");
    expect(rendered).toContain("name: alpha-node-red-flow-mcp-mcp-auth");
    expect(rendered).toContain("mountPath: /data");
    expect(rendered).toContain("mountPath: /tmp");
    expect(rendered).toContain("readOnlyRootFilesystem: true");
    expect(rendered).not.toContain("nodered/node-red");
    expect(rendered).not.toContain("smart-home");
    expect(rendered).not.toContain("node-red-mcp");
  });

  it("uses release-scoped names across multiple releases", () => {
    const alpha = helm(["template", "alpha", chart, ...MINIMAL_SETS]);
    const beta = helm(["template", "beta", chart, ...MINIMAL_SETS]);
    expect(alpha).toContain("name: alpha-node-red-flow-mcp");
    expect(alpha).not.toContain("beta-node-red-flow-mcp");
    expect(beta).toContain("name: beta-node-red-flow-mcp");
    expect(beta).not.toContain("alpha-node-red-flow-mcp");
  });

  it("wires existing secrets without creating chart-managed Secret manifests", () => {
    const rendered = helm([
      "template",
      "rel",
      chart,
      "--set",
      "nodeRed.url=https://nodered.example.com",
      "--set",
      "mcpAuth.mode=clientsFile",
      "--set",
      "mcpAuth.existingSecret=my-mcp-clients",
      "--set",
      "nodeRed.auth.mode=password",
      "--set",
      "nodeRed.auth.existingSecret=my-nr-auth",
    ]);
    expect(rendered).not.toContain("kind: Secret");
    expect(rendered).not.toContain("checksum/mcp-auth:");
    expect(rendered).not.toContain("checksum/nodered-auth:");
    expect(rendered).toContain("secretName: my-mcp-clients");
    expect(rendered).toContain("name: my-nr-auth");
    expect(rendered).toContain("MCP_CLIENTS_FILE");
    expect(rendered).toContain("NODERED_USERNAME");
    expect(rendered).toContain("NODERED_PASSWORD");
  });

  it("creates chart-managed secrets for clientsJson and Node-RED password or token auth", () => {
    const tmp = mkdtempSync(join(tmpdir(), "helm-chart-test-"));
    try {
      const clientsPath = join(tmp, "clients.json");
      writeFileSync(clientsPath, JSON.stringify([{ token: "t", client: "c", tier: "read" }]));
      const pwRendered = helm([
        "template",
        "rel",
        chart,
        "--set",
        "nodeRed.url=http://nr:1880",
        "--set",
        "mcpAuth.mode=clientsFile",
        "--set-file",
        `mcpAuth.clientsJson=${clientsPath}`,
        "--set",
        "nodeRed.auth.mode=password",
        "--set",
        "nodeRed.auth.username=admin",
        "--set",
        "nodeRed.auth.password=secret-pw",
      ]);
      expect(pwRendered).toContain("kind: Secret");
      expect(pwRendered).toContain("checksum/mcp-auth:");
      expect(pwRendered).toContain("checksum/nodered-auth:");
      expect(pwRendered).toContain("name: rel-node-red-flow-mcp-nodered-auth");
      expect(pwRendered).toContain("NODERED_USERNAME");
      expect(pwRendered).toContain("NODERED_PASSWORD");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const tokRendered = helm([
      "template",
      "rel",
      chart,
      ...MINIMAL_SETS,
      "--set",
      "nodeRed.auth.mode=token",
      "--set",
      "nodeRed.auth.token=static-tok",
    ]);
    expect(tokRendered).toContain("NODERED_TOKEN");
    expect(tokRendered).toContain("name: rel-node-red-flow-mcp-nodered-auth");
  });

  it("uses emptyDir and RollingUpdate when persistence is disabled", () => {
    const rendered = helm(["template", "rel", chart, ...MINIMAL_SETS, "--set", "persistence.enabled=false"]);
    expect(rendered).not.toContain("kind: PersistentVolumeClaim");
    expect(rendered).toContain("type: RollingUpdate");
    expect(rendered).toContain("emptyDir: {}");
  });

  it("renders optional Ingress and NetworkPolicy when enabled", () => {
    const rendered = helm([
      "template",
      "rel",
      chart,
      ...MINIMAL_SETS,
      "--set",
      "ingress.enabled=true",
      "--set",
      "ingress.hosts[0].host=mcp.example.com",
      "--set",
      "ingress.hosts[0].paths[0].path=/",
      "--set",
      "ingress.hosts[0].paths[0].pathType=Prefix",
      "--set",
      "networkPolicy.enabled=true",
      "--set",
      "networkPolicy.ingressFrom[0].namespaceSelector.matchLabels.access=mcp",
    ]);
    expect(rendered).toContain("kind: Ingress");
    expect(rendered).toContain('host: "mcp.example.com"');
    expect(rendered).toContain("kind: NetworkPolicy");
    expect(rendered).toContain("access: mcp");
  });

  it("rejects invalid configurations via values.schema.json", () => {
    expectHelmFailure(["template", "rel", chart, "--set", "mcpAuth.token=t"], /nodeRed\.url|pattern/);
    expectHelmFailure(
      ["template", "rel", chart, "--set", "nodeRed.url=ftp://bad", "--set", "mcpAuth.token=t"],
      /pattern/,
    );
    expectHelmFailure(
      ["template", "rel", chart, ...MINIMAL_SETS, "--set", "mcpAuth.tokenTier=superadmin"],
      /enum|superadmin/,
    );
    expectHelmFailure(
      ["template", "rel", chart, "--set", "nodeRed.url=http://nr:1880"],
      /values don't meet the specifications|mcpAuth/,
    );
    expectHelmFailure(
      ["template", "rel", chart, "--set", "nodeRed.url=http://nr:1880", "--set", "mcpAuth.mode=clientsFile"],
      /values don't meet the specifications|mcpAuth/,
    );
    expectHelmFailure(
      [
        "template",
        "rel",
        chart,
        ...MINIMAL_SETS,
        "--set",
        "nodeRed.auth.mode=password",
        "--set",
        "nodeRed.auth.username=admin",
      ],
      /values don't meet the specifications|nodeRed/,
    );
    expectHelmFailure(
      ["template", "rel", chart, ...MINIMAL_SETS, "--set", "nodeRed.auth.mode=token"],
      /values don't meet the specifications|nodeRed/,
    );
    expectHelmFailure(
      ["template", "rel", chart, ...MINIMAL_SETS, "--set", "autoRollback.mode=invalid"],
      /enum|invalid/,
    );
    expectHelmFailure(
      ["template", "rel", chart, ...MINIMAL_SETS, "--set", "ingress.enabled=true"],
      /values don't meet the specifications|hosts|minItems/,
    );
  });
});
