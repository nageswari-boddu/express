
const fs = require("fs");
const path = require("path");
const { createInstrumenter } = require("istanbul-lib-instrument");

const ROOT = path.resolve(__dirname, "..");
const SOURCE_DIR = path.join(ROOT, "src");
const DIST_DIR = path.join(ROOT, "dist");
const DIST_SRC_DIR = path.join(DIST_DIR, "src");

const instrumenter = createInstrumenter({
    coverageVariable: "__coverage__",
    compact: false,
    preserveComments: true,
    produceSourceMap: false
});

function copyRequiredFiles() {
    fs.rmSync(DIST_DIR, {
        recursive: true,
        force: true
    });

    fs.mkdirSync(DIST_DIR, {
        recursive: true
    });

    // Copy source tree and static assets.
    fs.cpSync(SOURCE_DIR, DIST_SRC_DIR, {
        recursive: true
    });

    // Copy application entry point and Knex configuration.
    fs.copyFileSync(
        path.join(ROOT, "server.js"),
        path.join(DIST_DIR, "server.js")
    );

    fs.copyFileSync(
        path.join(ROOT, "knexfile.js"),
        path.join(DIST_DIR, "knexfile.js")
    );

    // Preserve database module, migrations and seeds.
    fs.cpSync(
        path.join(ROOT, "db"),
        path.join(DIST_DIR, "db"),
        { recursive: true }
    );

}

function instrumentDirectory(directory) {
    const entries = fs.readdirSync(directory, {
        withFileTypes: true
    });

    for (const entry of entries) {
        const filePath = path.join(directory, entry.name);
        const relativePath = path.relative(SOURCE_DIR, filePath);

        // Exclude frontend browser JavaScript.
        if (relativePath.split(path.sep)[0] === "public") {
            continue;
        }

        if (entry.isDirectory()) {
            instrumentDirectory(filePath);
            continue;
        }

        if (!entry.isFile() || !entry.name.endsWith(".js")) {
            continue;
        }

        const outputPath = path.join(DIST_SRC_DIR, relativePath);
        const source = fs.readFileSync(filePath, "utf8");

        const instrumentedSource = instrumenter.instrumentSync(
            source,
            filePath
        );

        fs.writeFileSync(
            outputPath,
            instrumentedSource,
            "utf8"
        );

        console.log(`[INSTRUMENTED] ${relativePath}`);
    }
}



function build() {
    console.log("Starting backend instrumentation build...\n");

    if (!fs.existsSync(SOURCE_DIR)) {
        throw new Error(`Source directory not found: ${SOURCE_DIR}`);
    }

    if (!fs.existsSync(path.join(ROOT, "server.js"))) {
        throw new Error("server.js not found.");
    }

    copyRequiredFiles();
    instrumentDirectory(SOURCE_DIR);

    console.log("\nBuild completed successfully.");
    console.log(`Instrumented application: ${DIST_DIR}`);
}

try {
    build();
} catch (error) {
    console.error("\nBuild failed:");
    console.error(error);
    process.exitCode = 1;
}
