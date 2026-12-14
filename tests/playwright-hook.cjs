
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");

const ROOT = process.cwd();

const PORT = Number(
    process.env.BACKEND_PORT || process.env.PORT || 3000
);

const BASE_URL = (
    process.env.BACKEND_COVERAGE_URL ||
    `http://127.0.0.1:${PORT}`
).replace(/\/+$/, "");

const APP_PATH = path.join(ROOT, "dist", "src", "app.js");
const RUNTIME_PATH = path.join(ROOT, "tests", "coverage-runtime.js");

const REPORT_PATH = path.join(
    ROOT,
    "coverage",
    "per-test",
    "playwright"
);

const COVERAGE_TOKEN = crypto.randomBytes(32).toString("hex");
const activeTests = new Map();

let backend = null;

/*
 * This helper runs in a separate Node process.
 * It makes HTTP requests while the Playwright process
 * remains synchronously blocked.
 */
const SYNC_HTTP_SCRIPT = `
const http = require("http");
const https = require("https");

const [method, url, token, bodyText] = process.argv.slice(1);
const target = new URL(url);
const client = target.protocol === "https:" ? https : http;

const options = {
    method,
    hostname: target.hostname,
    port: target.port || (target.protocol === "https:" ? 443 : 80),
    path: target.pathname + target.search,
    headers: {
        "x-playwright-coverage-token": token,
        "Content-Type": "application/json"
    },
    timeout: 8000
};

if (bodyText !== undefined && bodyText !== "") {
    options.headers["Content-Length"] =
        Buffer.byteLength(bodyText);
}

const req = client.request(options, res => {
    let data = "";

    res.setEncoding("utf8");
    res.on("data", chunk => data += chunk);

    res.on("end", () => {
        process.stdout.write(JSON.stringify({
            status: res.statusCode,
            body: data
        }));
    });
});

req.on("timeout", () => {
    req.destroy(new Error("HTTP request timed out"));
});

req.on("error", error => {
    process.stderr.write(error.message);
    process.exitCode = 2;
});

if (bodyText !== undefined && bodyText !== "") {
    req.write(bodyText);
}

req.end();
`;

/*
 * Synchronous authenticated request.
 * The reporter cannot move to the next lifecycle event
 * until this request has completed.
 */
function coverageRequest(method, endpoint, body) {
    const url = `${BASE_URL}${endpoint}`;
    const bodyText = body === undefined ? "" : JSON.stringify(body);

    console.log(`[COVERAGE REQUEST] ${method} ${url}`);

    const output = execFileSync(
        process.execPath,
        [
            "-e",
            SYNC_HTTP_SCRIPT,
            method,
            url,
            COVERAGE_TOKEN,
            bodyText
        ],
        {
            cwd: ROOT,
            env: {
                ...process.env,
                NODE_OPTIONS: ""
            },
            encoding: "utf8",
            timeout: 12000,
            windowsHide: true,
            maxBuffer: 2 * 1024 * 1024
        }
    );

    const result = JSON.parse(output);

    let data;

    try {
        data = result.body ? JSON.parse(result.body) : {};
    } catch {
        data = result.body;
    }

    if (result.status < 200 || result.status >= 300) {
        throw new Error(
            `HTTP ${result.status}: ${
                typeof data === "string"
                    ? data
                    : JSON.stringify(data)
            }`
        );
    }

    return data;
}

/*
 * Start the instrumented backend.
 *
 * This function is deliberately synchronous.
 * It runs when this file is preloaded by NODE_OPTIONS,
 * before Playwright starts executing tests.
 */
function startBackend() {
    if (!fs.existsSync(APP_PATH)) {
        throw new Error(
            `Instrumented application not found: ${APP_PATH}. Run the instrumentation build first.`
        );
    }

    if (!fs.existsSync(RUNTIME_PATH)) {
        throw new Error(
            `Coverage runtime not found: ${RUNTIME_PATH}`
        );
    }

    console.log(
        "\n[PLAYWRIGHT COVERAGE] Starting instrumented backend..."
    );

    console.log("[DEBUG] Backend app:", APP_PATH);
    console.log("[DEBUG] Runtime:", RUNTIME_PATH);
    console.log("[DEBUG] Backend URL:", BASE_URL);

    const childScript = `
        const app = require(${JSON.stringify(APP_PATH)});
        const runtime = require(${JSON.stringify(RUNTIME_PATH)});

        runtime.attachCoverageRoutes(
            app,
            process.env.PLAYWRIGHT_COVERAGE_TOKEN
        );

        const originalHandle = app.handle;

        app.handle = function(req, res, next) {
            console.log(
                "[BACKEND REQUEST] " +
                req.method + " " + req.url
            );

            res.on("finish", () => {
                console.log(
                    "[BACKEND RESPONSE] " +
                    req.method + " " +
                    req.url + " -> " +
                    res.statusCode
                );
            });

            return originalHandle.call(this, req, res, next);
        };

        const port = Number(process.env.PORT || 3000);

        const server = app.listen(port, () => {
            console.log(
                "[PLAYWRIGHT BACKEND] Listening:",
                server.address()
            );
        });

        server.on("error", error => {
            console.error("[PLAYWRIGHT BACKEND ERROR]", error);
            process.exit(1);
        });
    `;

    backend = spawn(
        process.execPath,
        ["-e", childScript],
        {
            cwd: ROOT,
            env: {
                ...process.env,
                NODE_OPTIONS: "",
                PORT: String(PORT),
                PLAYWRIGHT_COVERAGE_TOKEN: COVERAGE_TOKEN
            },
            stdio: "inherit",
            windowsHide: true
        }
    );

    console.log("[DEBUG] Backend process PID:", backend.pid);

    backend.on("exit", (code, signal) => {
        console.log(
            `[PLAYWRIGHT BACKEND EXIT] code=${code}, signal=${signal}`
        );
    });

    /*
     * Wait synchronously for the real coverage health endpoint.
     * Playwright cannot proceed until this loop completes.
     */
    const timeoutMs = 30000;
    const startTime = Date.now();
    let ready = false;

    while (Date.now() - startTime < timeoutMs) {
        if (backend.exitCode !== null) {
            throw new Error(
                `Backend exited before becoming ready. Exit code: ${backend.exitCode}`
            );
        }

        try {
            const health = coverageRequest(
                "GET",
                "/__coverage__/health"
            );

            if (
                health.success === true &&
                health.runtime === "playwright-coverage"
            ) {
                ready = true;
                break;
            }
        } catch (error) {
            if (error.message.includes("HTTP 401")) {
                stopBackend();

                throw new Error(
                    "Coverage health endpoint rejected the token. Check coverage-runtime.js."
                );
            }
        }

        /*
         * Synchronous wait: no asynchronous reporter startup race.
         */
        Atomics.wait(
            new Int32Array(new SharedArrayBuffer(4)),
            0,
            0,
            300
        );
    }

    if (!ready) {
        stopBackend();

        throw new Error(
            `Backend did not become ready within ${timeoutMs / 1000} seconds. Check whether port ${PORT} is already in use.`
        );
    }

    console.log(
        "[PLAYWRIGHT BACKEND] Verified and ready at",
        BASE_URL
    );
}

/*
 * Stop the backend process.
 */
function stopBackend() {
    if (backend && backend.exitCode === null) {
        console.log(
            "\n[PLAYWRIGHT COVERAGE] Stopping backend..."
        );

        backend.kill();
    }

    backend = null;
}

/*
 * Ensure the backend is stopped if the Playwright process exits.
 */
process.once("exit", stopBackend);

/*
 * Safe folder/file names.
 */
function safeName(value) {
    return String(value)
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
        .replace(/\s+/g, "_")
        .slice(0, 150);
}

/*
 * Save one test's backend coverage JSON.
 */
function saveCoverage(test, result, coverage) {
    const relativeFile = path.relative(
        path.join(ROOT, "tests", "e2e"),
        test.location.file
    );

    const testFolder = path.join(
        REPORT_PATH,
        relativeFile,
        `${safeName(test.title)}-retry-${result.retry}`
    );

    fs.mkdirSync(testFolder, {
        recursive: true
    });

    const reportFile = path.join(
        testFolder,
        "backend.json"
    );

    fs.writeFileSync(
        reportFile,
        JSON.stringify(coverage, null, 2),
        "utf8"
    );

    console.log("[COVERAGE SUCCESS] Saved:", reportFile);
}

/*
 * Playwright reporter.
 *
 * Lifecycle methods are synchronous so coverage sessions
 * cannot overlap or be attributed to the wrong test.
 */
class PlaywrightCoverageReporter {
    onBegin() {
        if (!backend || backend.exitCode !== null) {
            throw new Error(
                "Instrumented backend is not running before test execution."
            );
        }

        console.log(
            "[PLAYWRIGHT COVERAGE] Reporter ready; backend is already running."
        );
    }

    onTestBegin(test) {
        console.log(
            `\n[PLAYWRIGHT TEST START] ${test.title}`
        );

        const testId = crypto.randomUUID();

        const response = coverageRequest(
            "POST",
            "/__coverage__/start",
            { testId }
        );

        if (response.success !== true) {
            throw new Error(
                `Could not start coverage session for ${test.title}`
            );
        }

        activeTests.set(test.id, testId);

        console.log(
            "[PLAYWRIGHT COVERAGE START]",
            test.title,
            response.summary
        );
    }

    onTestEnd(test, result) {
        console.log(
            `\n[PLAYWRIGHT TEST END] ${test.title}`
        );

        const testId = activeTests.get(test.id);

        if (!testId) {
            throw new Error(
                `No active coverage session found for ${test.title}`
            );
        }

        try {
            const response = coverageRequest(
                "POST",
                "/__coverage__/end",
                { testId }
            );

            if (response.success !== true) {
                throw new Error(
                    `Coverage collection failed for ${test.title}`
                );
            }

            console.log(
                "[PLAYWRIGHT COVERAGE DELTA]",
                response.summary
            );

            saveCoverage(
                test,
                result,
                response.coverage || {}
            );
        } finally {
            activeTests.delete(test.id);
        }
    }

    onEnd() {
        stopBackend();
    }
}

/*
 * Detect Playwright CLI execution.
 */
const entryPoint = (
    process.argv[1] || ""
).replace(/\\/g, "/").toLowerCase();

const isPlaywrightCLI =
    entryPoint.includes("/node_modules/@playwright/test/cli.js") ||
    entryPoint.includes("/node_modules/playwright/cli.js") ||
    entryPoint.endsWith("/playwright/cli.js");

const testIndex = process.argv.indexOf("test");

const hasReporter = process.argv.some(
    arg =>
        arg === "--reporter" ||
        arg.startsWith("--reporter=")
);

if (isPlaywrightCLI && testIndex !== -1) {
    /*
     * Start and verify backend before Playwright begins
     * loading and executing the test run.
     */
    startBackend();

    /*
     * Inject the custom reporter and force one worker.
     */
    if (!hasReporter) {
        process.argv.splice(
            testIndex + 1,
            0,
            "--reporter=list,./tests/playwright-hook.cjs",
            "--workers=1"
        );
    }
}

module.exports = PlaywrightCoverageReporter;
