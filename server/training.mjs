import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createBailianGateway } from "./bailian.mjs";

const defaultDist = fileURLToPath(new URL("../dist/training-release/", import.meta.url));
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};
const securityHeaders = {
  "Content-Security-Policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'none'",
  ].join("; "),
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

async function readRelease(dist) {
  const root = await realpath(dist);
  const manifest = JSON.parse(await readFile(resolve(root, "training-release.json"), "utf8"));
  const { version, base, assets } = manifest;
  if (
    version !== 1 ||
    typeof base !== "string" ||
    !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base) ||
    !Array.isArray(assets) ||
    !assets.length ||
    assets.some(
      (asset) => typeof asset !== "string" || !/^assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(asset),
    )
  ) {
    throw new Error("Invalid training release manifest");
  }

  async function prepareFile(relativePath, cacheControl) {
    const requested = resolve(root, relativePath);
    const path = await realpath(requested);
    const info = await stat(path);
    if (!path.startsWith(`${root}${sep}`) || path !== requested || !info.isFile()) {
      throw new Error("Training release file is outside its expected location");
    }
    return {
      path,
      headers: {
        "Cache-Control": cacheControl,
        "Content-Length": info.size,
        "Content-Type": mimeTypes[extname(relativePath)] || "application/octet-stream",
      },
    };
  }

  const html = await prepareFile("training.html", "no-cache");
  const files = await Promise.all(
    assets.map(async (asset) => [
      `${base}${asset}`,
      await prepareFile(asset, "public, max-age=31536000, immutable"),
    ]),
  );
  return { base, files: new Map([[base, html], [`${base}training.html`, html], ...files]) };
}

function reply(res, status, message, headers = {}) {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    ...headers,
  });
  res.end(message);
}

export async function createTrainingServer({
  env = process.env,
  dist = env.DATABLOCKS_TRAINING_DIST || defaultDist,
  fetchImpl = globalThis.fetch,
} = {}) {
  const release = await readRelease(dist);
  const { base, files } = release;
  const gateway = createBailianGateway({ env, fetchImpl, pathPrefix: `${base}api/bailian` });
  const health = JSON.stringify({ status: "ok", release: env.DATABLOCKS_RELEASE_ID || null });

  return createServer({ headersTimeout: 10_000, requestTimeout: 120_000 }, async (req, res) => {
    for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);
    try {
      const pathname = req.url?.split("?", 1)[0];
      if (!pathname?.startsWith("/") || pathname.startsWith("//")) {
        reply(res, 400, "Bad request");
        return;
      }
      if (await gateway(req, res)) return;

      const file = files.get(pathname);
      const isHealth = pathname === `${base}healthz`;
      const isRedirect = base !== "/" && (pathname === "/" || pathname === base.slice(0, -1));
      if (!file && !isHealth && !isRedirect) {
        reply(res, 404, "Not found");
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        reply(res, 405, "Method not allowed", { Allow: "GET, HEAD" });
        return;
      }
      if (isRedirect) {
        reply(res, 308, undefined, { Location: base });
        return;
      }
      if (isHealth) {
        reply(res, 200, health, { "Content-Type": mimeTypes[".json"] });
        return;
      }
      res.writeHead(200, file.headers);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const stream = createReadStream(file.path);
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
    } catch {
      if (res.headersSent) res.destroy();
      else reply(res, 500, "Request failed");
    }
  });
}

async function start() {
  const host = process.env.DATABLOCKS_TRAINING_HOST || "0.0.0.0";
  const port = Number(process.env.DATABLOCKS_TRAINING_PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error("Invalid training port");

  const server = await createTrainingServer();
  server.listen(port, host, () => console.log(`Training workbench listening on ${host}:${port}`));
  server.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  const stop = () => {
    const timeout = setTimeout(() => {
      server.closeAllConnections();
      process.exit(1);
    }, 15_000).unref();
    server.close(() => clearTimeout(timeout));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  start().catch((error) => {
    console.error(`Training workbench failed to start: ${error.message}`);
    process.exitCode = 1;
  });
}
