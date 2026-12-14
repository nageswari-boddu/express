
"use strict";

const activeTests = new Map();

/*
 * Clone the current Istanbul coverage object.
 */
function cloneCoverage() {
    const coverage = global.__coverage__ || {};
    return JSON.parse(JSON.stringify(coverage));
}

/*
 * Calculate counter differences.
 */
function subtractCounters(before = {}, after = {}) {
    const result = {};

    for (const key of Object.keys(after)) {
        result[key] = Math.max(
            0,
            after[key] - (before[key] || 0)
        );
    }

    return result;
}

/*
 * Calculate branch counter differences.
 */
function subtractBranches(before = {}, after = {}) {
    const result = {};

    for (const key of Object.keys(after)) {
        const previous = before[key] || [];

        result[key] = after[key].map((count, index) =>
            Math.max(0, count - (previous[index] || 0))
        );
    }

    return result;
}

/*
 * Calculate per-test coverage.
 */
function calculateDelta(before = {}, after = {}) {
    const result = {};

    for (const filePath of Object.keys(after)) {
        const previous = before[filePath] || {};
        const current = after[filePath];

        result[filePath] = {
            ...current,
            s: subtractCounters(previous.s, current.s),
            f: subtractCounters(previous.f, current.f),
            b: subtractBranches(previous.b, current.b)
        };
    }

    return result;
}

/*
 * Summarize Istanbul coverage.
 */
function summarizeCoverage(coverage = {}) {
    const summary = {
        files: Object.keys(coverage).length,
        statements: { total: 0, covered: 0 },
        functions: { total: 0, covered: 0 },
        branches: { total: 0, covered: 0 }
    };

    for (const file of Object.values(coverage)) {
        for (const count of Object.values(file.s || {})) {
            summary.statements.total++;
            if (count > 0) summary.statements.covered++;
        }

        for (const count of Object.values(file.f || {})) {
            summary.functions.total++;
            if (count > 0) summary.functions.covered++;
        }

        for (const counts of Object.values(file.b || {})) {
            for (const count of counts) {
                summary.branches.total++;
                if (count > 0) summary.branches.covered++;
            }
        }
    }

    return summary;
}

/*
 * Attach Playwright coverage endpoints.
 *
 * The token is passed explicitly by the Playwright
 * backend process rather than captured at module load.
 */
function attachCoverageRoutes(app, suppliedToken) {
    const coverageToken =
        suppliedToken || process.env.PLAYWRIGHT_COVERAGE_TOKEN;

    if (!coverageToken) {
        throw new Error(
            "PLAYWRIGHT_COVERAGE_TOKEN is required to attach coverage routes."
        );
    }

    function isAuthorized(req) {
        const receivedToken =
            req.headers["x-playwright-coverage-token"];

        return (
            typeof receivedToken === "string" &&
            receivedToken === coverageToken
        );
    }

    app.get("/__coverage__/health", (req, res) => {
        if (!isAuthorized(req)) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized"
            });
        }

        return res.json({
            success: true,
            runtime: "playwright-coverage"
        });
    });

    app.post("/__coverage__/start", (req, res) => {
        if (!isAuthorized(req)) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized"
            });
        }

        const testId = req.body && req.body.testId;

        if (!testId || typeof testId !== "string") {
            return res.status(400).json({
                success: false,
                message: "testId is required"
            });
        }

        if (activeTests.has(testId)) {
            return res.status(409).json({
                success: false,
                message: "Coverage session already exists"
            });
        }

        const baseline = cloneCoverage();

        activeTests.set(testId, {
            baseline,
            startedAt: Date.now()
        });

        const summary = summarizeCoverage(baseline);

        console.log(
            "\n[PLAYWRIGHT COVERAGE START]",
            testId,
            summary
        );

        return res.json({
            success: true,
            testId,
            summary
        });
    });

    app.post("/__coverage__/end", (req, res) => {
        if (!isAuthorized(req)) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized"
            });
        }

        const testId = req.body && req.body.testId;

        if (!testId || typeof testId !== "string") {
            return res.status(400).json({
                success: false,
                message: "testId is required"
            });
        }

        const session = activeTests.get(testId);

        if (!session) {
            return res.status(404).json({
                success: false,
                message: "Coverage session not found"
            });
        }

        try {
            const finalCoverage = cloneCoverage();

            const delta = calculateDelta(
                session.baseline,
                finalCoverage
            );

            const summary = summarizeCoverage(delta);

            console.log(
                "\n[PLAYWRIGHT COVERAGE END]",
                testId,
                summary
            );

            return res.json({
                success: true,
                testId,
                durationMs: Date.now() - session.startedAt,
                summary,
                coverage: delta
            });
        } catch (error) {
            console.error(
                "[PLAYWRIGHT COVERAGE ERROR]",
                error
            );

            return res.status(500).json({
                success: false,
                message: error.message
            });
        } finally {
            activeTests.delete(testId);
        }
    });

    console.log(
        "[PLAYWRIGHT COVERAGE] Runtime endpoints attached"
    );
}

module.exports = {
    attachCoverageRoutes,
    cloneCoverage,
    calculateDelta,
    summarizeCoverage
};
