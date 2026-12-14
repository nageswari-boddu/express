
const fs = require("fs");
const path = require("path");

const ROOT = process.cwd();

// --------------------------------------------------
// PART 1: Jest CLI bootstrap
// --------------------------------------------------

const entryPoint = process.argv[1] || "";

const isJestCLI =
    /[\\/]node_modules[\\/](jest|jest-cli)[\\/]bin[\\/]jest\.js$/i
        .test(entryPoint);

if (isJestCLI) {
    const hasSetup = process.argv.some(arg =>
        arg === "--setupFilesAfterEnv" ||
        arg.startsWith("--setupFilesAfterEnv=")
    );

    if (!hasSetup) {
        process.argv.push(
            "--setupFilesAfterEnv=./tests/jest-coverage-hook.cjs"
        );
    }

    const hasMapper = process.argv.some(arg =>
        arg === "--moduleNameMapper" ||
        arg.startsWith("--moduleNameMapper=")
    );

    if (!hasMapper) {
        const mapper = {
            "^\\.\\.(?:/\\.\\.)*/src/(.*)$":
                "<rootDir>/dist/src/$1",

            "^\\.\\.(?:/\\.\\.)*/db/(.*)$":
                "<rootDir>/dist/db/$1"
        };

        process.argv.push(
            `--moduleNameMapper=${JSON.stringify(mapper)}`
        );
    }
}

// --------------------------------------------------
// PART 2: Coverage collection
// Register hooks only inside Jest's test environment
// --------------------------------------------------

if (
    typeof beforeEach === "function" &&
    typeof afterEach === "function"
) {
    let baselineCoverage = {};

    function cloneCoverage() {
        return JSON.parse(
            JSON.stringify(global.__coverage__ || {})
        );
    }

    function subtractCounters(after = {}, before = {}) {
        const result = {};

        for (const key of Object.keys(after)) {
            result[key] = Math.max(
                0,
                after[key] - (before[key] || 0)
            );
        }

        return result;
    }

    function subtractBranches(after = {}, before = {}) {
        const result = {};

        for (const key of Object.keys(after)) {
            result[key] = after[key].map((count, index) => {
                return Math.max(
                    0,
                    count - (before[key]?.[index] || 0)
                );
            });
        }

        return result;
    }

    function calculateCoverageDelta(before, after) {
        const coverage = {};

        for (const filePath of Object.keys(after)) {
            const current = after[filePath];
            const previous = before[filePath] || {};

            const fileCoverage = {
                ...current,
                s: subtractCounters(current.s, previous.s),
                f: subtractCounters(current.f, previous.f),
                b: subtractBranches(current.b, previous.b)
            };

            const hasExecution =
                Object.values(fileCoverage.s)
                    .some(count => count > 0) ||
                Object.values(fileCoverage.f)
                    .some(count => count > 0) ||
                Object.values(fileCoverage.b)
                    .some(counts =>
                        counts.some(count => count > 0)
                    );

            if (hasExecution) {
                coverage[filePath] = fileCoverage;
            }
        }

        return coverage;
    }

    function safeName(value) {
        return value
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, "")
            .slice(0, 100);
    }

    beforeEach(() => {
        baselineCoverage = cloneCoverage();
    });

    afterEach(() => {
        const finalCoverage = cloneCoverage();

        const testState = expect.getState();

        const testName =
            testState.currentTestName || "unnamed-test";

        const testFile =
            testState.testPath || "unknown-test";

        const relativeFile = path
            .relative(ROOT, testFile)
            .replace(/[\\/]/g, "__");

        const coverageDelta = calculateCoverageDelta(
            baselineCoverage,
            finalCoverage
        );

        const outputDir = path.join(
            ROOT,
            "coverage",
            "per-test",
            "jest",
            relativeFile,
            safeName(testName)
        );

        fs.mkdirSync(outputDir, {
            recursive: true
        });

        fs.writeFileSync(
            path.join(outputDir, "backend.json"),
            JSON.stringify(coverageDelta, null, 2),
            "utf8"
        );

        console.log(
            `[JEST COVERAGE] Saved: ${testName} ` +
            `(${Object.keys(coverageDelta).length} files)`
        );
    });

    console.log("[JEST COVERAGE] Hook registered.");
}
