const express = require("express");
const multer = require("multer");
const unzipper = require("unzipper");
const { exec, execFile } = require("child_process");
const fs = require("fs-extra");
const path = require("path");
const http = require("http");

const app = express();
const upload = multer({ dest: path.join(__dirname, "uploads") });

const APPS_DIR = path.join(__dirname, "apps");
const UPLOADS_DIR = path.join(__dirname, "uploads");
const DB_PATH = path.join(__dirname, "apps.json");
const PUBLIC_DOMAIN = process.env.PUBLIC_DOMAIN || "venkatengineer.site";
const NGINX_MAPPING_PATH = process.env.NGINX_MAPPING_PATH || "/etc/nginx/mapping.conf";
const NGINX_SUBDOMAIN_PATH = process.env.NGINX_SUBDOMAIN_PATH || "/etc/nginx/sites-available/subdomains";
const APP_INTERNAL_PORT = 3000;
const FIRST_HOST_PORT = Number(process.env.FIRST_HOST_PORT || 3001);
const activeDeployments = new Set();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(__dirname));

function isValidName(name) {
    return /^[a-z0-9-]+$/.test(name);
}

function shellQuote(value) {
    return `'${String(value).replace(/'/g, "'\"'\"'")}'`;
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    }[char]));
}

function run(command, options = {}) {
    return new Promise((resolve) => {
        exec(command, { maxBuffer: 1024 * 1024 * 20, ...options }, (error, stdout, stderr) => {
            resolve({
                command,
                ok: !error,
                code: error && typeof error.code !== "undefined" ? error.code : 0,
                stdout,
                stderr,
                error: error ? error.message : ""
            });
        });
    });
}

function runFile(command, args, options = {}) {
    return new Promise((resolve) => {
        execFile(command, args, { maxBuffer: 1024 * 1024 * 20, ...options }, (error, stdout, stderr) => {
            resolve({
                command: [command, ...args].join(" "),
                ok: !error,
                code: error && typeof error.code !== "undefined" ? error.code : 0,
                stdout,
                stderr,
                error: error ? error.message : ""
            });
        });
    });
}

function formatStepLog(title, result) {
    return [
        `\n===== ${title} =====`,
        `$ ${result.command}`,
        result.error ? `ERROR: ${result.error}` : "",
        result.stdout ? `STDOUT:\n${result.stdout}` : "STDOUT:",
        result.stderr ? `STDERR:\n${result.stderr}` : "STDERR:"
    ].filter(Boolean).join("\n");
}

async function writeFileWithSudo(filePath, content) {
    try {
        await fs.writeFile(filePath, content);
        return;
    } catch (err) {
        if (err.code !== "EACCES" && err.code !== "EPERM") throw err;
    }

    const tempPath = path.join("/tmp", `mini-paas-${process.pid}-${Date.now()}.tmp`);
    await fs.writeFile(tempPath, content);
    const result = await runFile("sudo", ["-n", "cp", tempPath, filePath]);
    await fs.remove(tempPath);
    if (!result.ok) {
        throw new Error(`Failed to write ${filePath} with sudo:\n${result.stderr || result.stdout || result.error}`);
    }
}

async function readApps() {
    await fs.ensureFile(DB_PATH);
    try {
        const apps = await fs.readJson(DB_PATH);
        return Array.isArray(apps) ? apps : [];
    } catch (err) {
        return [];
    }
}

async function writeApps(apps) {
    await fs.writeJson(DB_PATH, apps, { spaces: 2 });
}

async function saveApp(appRecord) {
    const apps = await readApps();
    const existingIndex = apps.findIndex((item) => item.name === appRecord.name);
    if (existingIndex >= 0) {
        apps[existingIndex] = { ...apps[existingIndex], ...appRecord };
    } else {
        apps.push(appRecord);
    }
    await writeApps(apps);
}

async function removeAppRecord(name) {
    const apps = await readApps();
    await writeApps(apps.filter((item) => item.name !== name));
}

async function nextHostPort() {
    const apps = await readApps();
    const used = apps
        .map((item) => Number(item.port))
        .filter((port) => Number.isInteger(port) && port >= FIRST_HOST_PORT);
    for (const port of await readMappedPorts()) {
        used.push(port);
    }
    for (const port of await readDockerHostPorts()) {
        used.push(port);
    }

    const usedSet = new Set(used);
    let port = FIRST_HOST_PORT;
    while (usedSet.has(port)) {
        port += 1;
    }
    return port;
}

async function readMappedPorts() {
    try {
        const mapping = await fs.readFile(NGINX_MAPPING_PATH, "utf8");
        return mapping
            .split(/\r?\n/)
            .map((line) => Number((line.trim().match(/\s+(\d+);?$/) || [])[1]))
            .filter((port) => Number.isInteger(port));
    } catch (err) {
        return [];
    }
}

async function readDockerHostPorts() {
    const result = await runFile("docker", ["ps", "--format", "{{.Ports}}"]);
    if (!result.ok) return [];

    const ports = [];
    const regex = /(?:0\.0\.0\.0|127\.0\.0\.1|\[::\]):(\d+)(?:-\d+)?->/g;
    let match;
    while ((match = regex.exec(result.stdout)) !== null) {
        ports.push(Number(match[1]));
    }
    return ports.filter((port) => Number.isInteger(port));
}

async function unzipProject(zipPath, appDir) {
    await new Promise((resolve, reject) => {
        fs.createReadStream(zipPath)
            .pipe(unzipper.Extract({ path: appDir }))
            .on("close", resolve)
            .on("error", reject);
    });
}

async function flattenSingleRootFolder(appDir) {
    await fs.remove(path.join(appDir, "__MACOSX"));
    await fs.remove(path.join(appDir, ".DS_Store"));
    const entries = await fs.readdir(appDir);
    if (entries.length !== 1) return false;

    const innerPath = path.join(appDir, entries[0]);
    const stat = await fs.lstat(innerPath);
    if (!stat.isDirectory()) return false;

    const innerFiles = await fs.readdir(innerPath);
    for (const file of innerFiles) {
        await fs.move(path.join(innerPath, file), path.join(appDir, file), { overwrite: true });
    }
    await fs.remove(innerPath);
    return true;
}

async function detectProject(appDir) {
    const hasRequirements = await fs.pathExists(path.join(appDir, "requirements.txt"));
    const hasPackageJson = await fs.pathExists(path.join(appDir, "package.json"));

    if (hasRequirements) return { type: "python", hasRequirements, hasPackageJson };
    if (hasPackageJson) return { type: "node", hasRequirements, hasPackageJson };
    return { type: "fallback", hasRequirements, hasPackageJson };
}

function createDockerfile(project, buildCmd, startCmd) {
    if (project.type === "python") {
        const finalStartCmd = startCmd || "python app.py";
        // PORT is injected for frameworks that read it; EXPOSE documents the required internal port.
        return {
            startCmd: finalStartCmd,
            content: [
                "FROM python:3.11",
                "WORKDIR /app",
                `ENV PORT=${APP_INTERNAL_PORT}`,
                "ENV HOST=0.0.0.0",
                "ENV FLASK_RUN_HOST=0.0.0.0",
                "COPY . .",
                `RUN python -c "from pathlib import Path; import re; [p.write_text(re.sub(r'app\\\\.run\\\\((?![^)]*\\\\bhost\\\\s*=)', 'app.run(host=\\\\\\"0.0.0.0\\\\\\", ', p.read_text(errors='ignore').replace('127.0.0.1', '0.0.0.0'))) for p in Path('.').rglob('*.py')]"`,
                "RUN if [ -f requirements.txt ]; then pip install --no-cache-dir -r requirements.txt; fi",
                buildCmd ? `RUN ${buildCmd}` : "",
                `EXPOSE ${APP_INTERNAL_PORT}`,
                `CMD ["sh", "-c", ${JSON.stringify(finalStartCmd)}]`,
                ""
            ].filter(Boolean).join("\n")
        };
    }

    if (project.type === "node") {
        const finalStartCmd = startCmd || "npm start";
        return {
            startCmd: finalStartCmd,
            content: [
                "FROM node:20",
                "WORKDIR /app",
                `ENV PORT=${APP_INTERNAL_PORT}`,
                "COPY package*.json ./",
                `RUN ${buildCmd || "npm install"}`,
                "COPY . .",
                `EXPOSE ${APP_INTERNAL_PORT}`,
                `CMD ["sh", "-c", ${JSON.stringify(finalStartCmd)}]`,
                ""
            ].join("\n")
        };
    }

    const finalStartCmd = startCmd || "python3 -m http.server 3000";
    return {
        startCmd: finalStartCmd,
        content: [
            "FROM ubuntu:22.04",
            "WORKDIR /app",
            `ENV PORT=${APP_INTERNAL_PORT}`,
            "RUN apt-get update && apt-get install -y python3 python3-pip nodejs npm && rm -rf /var/lib/apt/lists/*",
            "COPY . .",
            buildCmd ? `RUN ${buildCmd}` : "",
            `EXPOSE ${APP_INTERNAL_PORT}`,
            `CMD ["sh", "-c", ${JSON.stringify(finalStartCmd)}]`,
            ""
        ].filter(Boolean).join("\n")
    };
}

async function upsertNginxMapping(name, port) {
    const host = `${name}.${PUBLIC_DOMAIN}`;
    const line = `${host} ${port};`;
    let current = "";

    try {
        current = await fs.readFile(NGINX_MAPPING_PATH, "utf8");
    } catch (err) {
        if (err.code !== "ENOENT") throw err;
    }

    const lines = current
        .split(/\r?\n/)
        .filter((existingLine) => existingLine.trim() && !existingLine.trim().startsWith(`${host} `));

    lines.push(line);
    const next = `${lines.join("\n")}\n`;

    if (next === current) return false;
    await writeFileWithSudo(NGINX_MAPPING_PATH, next);
    return true;
}

async function ensureNginxSubdomainProxy() {
    const content = `server {
    listen 80;
    server_name *.${PUBLIC_DOMAIN};

    if ($backend_port = "") {
        return 404;
    }

    location / {
        proxy_pass http://127.0.0.1:$backend_port;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
    }
}
`;

    try {
        const current = await fs.readFile(NGINX_SUBDOMAIN_PATH, "utf8");
        if (current === content) return false;
    } catch (err) {
        if (err.code !== "ENOENT" && err.code !== "EACCES" && err.code !== "EPERM") throw err;
    }

    await writeFileWithSudo(NGINX_SUBDOMAIN_PATH, content);
    return true;
}

async function removeNginxMapping(name) {
    const host = `${name}.${PUBLIC_DOMAIN}`;
    let current = "";

    try {
        current = await fs.readFile(NGINX_MAPPING_PATH, "utf8");
    } catch (err) {
        if (err.code === "ENOENT") return false;
        throw err;
    }

    const lines = current
        .split(/\r?\n/)
        .filter((existingLine) => existingLine.trim() && !existingLine.trim().startsWith(`${host} `));
    const next = lines.length ? `${lines.join("\n")}\n` : "";

    if (next === current) return false;
    await writeFileWithSudo(NGINX_MAPPING_PATH, next);
    return true;
}

async function reloadNginxIfNeeded(changed) {
    if (!changed) return { ok: true, skipped: true, stdout: "", stderr: "", error: "" };
    return runFile("sudo", ["-n", "systemctl", "reload", "nginx"]);
}

async function getContainerStatus(containerName) {
    const result = await runFile("docker", ["inspect", "-f", "{{.State.Status}}", containerName]);
    if (!result.ok) return "missing";
    return result.stdout.trim() || "unknown";
}

async function enrichAppsWithStatus(apps) {
    const enriched = [];
    for (const record of apps) {
        if (activeDeployments.has(record.name)) {
            enriched.push(record);
            continue;
        }
        if (["build_failed", "run_failed", "nginx_reload_failed", "failed"].includes(record.status)) {
            enriched.push(record);
            continue;
        }
        enriched.push({ ...record, status: await getContainerStatus(record.containerName) });
    }
    return enriched;
}

async function appendDeployLog(logPath, logs) {
    await fs.ensureDir(path.dirname(logPath));
    await fs.writeFile(logPath, logs.join("\n"));
}

async function performDeployment({ name, buildCmd, startCmd, zipPath, appDir, imageName, containerName, port }) {
    const logPath = path.join(appDir, "deploy.log");
    const logs = [];
    activeDeployments.add(name);

    try {
        await saveApp({ name, status: "extracting", updatedAt: new Date().toISOString() });
        await fs.remove(appDir);
        await fs.ensureDir(appDir);
        await unzipProject(zipPath, appDir);
        await fs.remove(zipPath);

        const flattened = await flattenSingleRootFolder(appDir);
        const project = await detectProject(appDir);
        const dockerfile = createDockerfile(project, buildCmd, startCmd);

        await fs.writeFile(path.join(appDir, "Dockerfile"), dockerfile.content);
        logs.push(`Project type: ${project.type}`);
        logs.push(`Flattened single root folder: ${flattened ? "yes" : "no"}`);
        logs.push(`Internal app port: ${APP_INTERNAL_PORT}`);
        logs.push(`Host port: ${port}`);
        logs.push(`Start command: ${dockerfile.startCmd}`);
        await appendDeployLog(logPath, logs);

        await saveApp({
            name,
            containerName,
            imageName,
            port,
            status: "building",
            projectType: project.type,
            url: `https://${name}.${PUBLIC_DOMAIN}`,
            startCmd: dockerfile.startCmd,
            updatedAt: new Date().toISOString()
        });

        const removeExisting = await runFile("docker", ["rm", "-f", containerName]);
        logs.push(formatStepLog("Remove existing container", removeExisting));
        await appendDeployLog(logPath, logs);

        const buildResult = await run(`docker build -t ${shellQuote(imageName)} .`, { cwd: appDir });
        logs.push(formatStepLog("Docker build", buildResult));
        if (!buildResult.ok) {
            await saveApp({ name, status: "build_failed", updatedAt: new Date().toISOString() });
            await appendDeployLog(logPath, logs);
            return;
        }

        await saveApp({ name, status: "running_container", updatedAt: new Date().toISOString() });
        const runResult = await runFile("docker", [
            "run",
            "-d",
            "-p",
            `${port}:${APP_INTERNAL_PORT}`,
            "-e",
            `PORT=${APP_INTERNAL_PORT}`,
            "--name",
            containerName,
            imageName
        ]);
        logs.push(formatStepLog("Docker run", runResult));
        if (!runResult.ok) {
            await saveApp({ name, status: "run_failed", updatedAt: new Date().toISOString() });
            await appendDeployLog(logPath, logs);
            return;
        }

        const containerLogs = await runFile("docker", ["logs", "--tail", "200", containerName]);
        logs.push(formatStepLog("Initial container logs", containerLogs));

        const status = await getContainerStatus(containerName);
        if (!["running", "created"].includes(status)) {
            await saveApp({ name, status, updatedAt: new Date().toISOString() });
            await appendDeployLog(logPath, logs);
            return;
        }

        await saveApp({ name, status: "configuring_nginx", updatedAt: new Date().toISOString() });
        const nginxProxyChanged = await ensureNginxSubdomainProxy();
        const nginxChanged = await upsertNginxMapping(name, port);
        const nginxReload = await reloadNginxIfNeeded(nginxProxyChanged || nginxChanged);
        logs.push(formatStepLog(nginxProxyChanged || nginxChanged ? "Nginx reload" : "Nginx reload skipped", {
            command: nginxChanged ? "sudo systemctl reload nginx" : "mapping unchanged",
            ...nginxReload
        }));
        if (!nginxReload.ok) {
            await saveApp({ name, status: "nginx_reload_failed", updatedAt: new Date().toISOString() });
            await appendDeployLog(logPath, logs);
            return;
        }

        const record = {
            name,
            containerName,
            imageName,
            port,
            status,
            projectType: project.type,
            url: `https://${name}.${PUBLIC_DOMAIN}`,
            startCmd: dockerfile.startCmd,
            updatedAt: new Date().toISOString()
        };
        await saveApp(record);
        await appendDeployLog(logPath, logs);
    } catch (err) {
        const message = err.stack || err.message || String(err);
        logs.push(`\n===== Error =====\n${message}`);
        await appendDeployLog(logPath, logs);
        await saveApp({ name, containerName, imageName, status: "failed", updatedAt: new Date().toISOString() });
    } finally {
        activeDeployments.delete(name);
    }
}

app.post("/deploy", upload.single("project"), async (req, res) => {
    const name = (req.body.name || "").trim().toLowerCase();
    const buildCmd = (req.body.build || "").trim();
    const startCmd = (req.body.start || "").trim();

    if (!req.file) {
        return res.status(400).json({ error: "Project ZIP is required" });
    }

    if (!isValidName(name)) {
        await fs.remove(req.file.path);
        return res.status(400).json({ error: "Subdomain can only contain lowercase letters, numbers, and hyphens" });
    }

    const appDir = path.join(APPS_DIR, name);
    const imageName = `mini-paas-${name}`;
    const containerName = `mini-paas-${name}`;
    const port = await nextHostPort();
    const record = {
        name,
        containerName,
        imageName,
        port,
        status: "queued",
        projectType: "detecting",
        url: `https://${name}.${PUBLIC_DOMAIN}`,
        startCmd: startCmd || "",
        updatedAt: new Date().toISOString()
    };

    await saveApp(record);
    await fs.ensureDir(appDir);
    await fs.writeFile(path.join(appDir, "deploy.log"), [
        "Deployment queued.",
        "The build is running in the background to avoid Cloudflare request timeouts.",
        `Host port: ${port}`,
        startCmd ? `Requested start command: ${startCmd}` : "Requested start command: default"
    ].join("\n"));

    setImmediate(() => {
        performDeployment({
            name,
            buildCmd,
            startCmd,
            zipPath: req.file.path,
            appDir,
            imageName,
            containerName,
            port
        }).catch((err) => console.error(`Deployment task failed for ${name}:`, err));
    });

    res.status(202).json({
        message: "Deployment started",
        app: record,
        logs: "Deployment queued. Use View logs to watch build output."
    });
});

app.get("/apps", async (req, res) => {
    const apps = await enrichAppsWithStatus(await readApps());
    await writeApps(apps);
    res.json(apps);
});

app.post("/stop", async (req, res) => {
    const name = (req.body.name || "").trim().toLowerCase();
    if (!isValidName(name)) return res.status(400).json({ error: "Valid app name is required" });

    const apps = await readApps();
    const record = apps.find((item) => item.name === name);
    if (!record) return res.status(404).json({ error: "App not found" });

    const result = await runFile("docker", ["stop", record.containerName]);
    const status = result.ok ? "exited" : await getContainerStatus(record.containerName);
    await saveApp({ ...record, status, updatedAt: new Date().toISOString() });

    res.status(result.ok ? 200 : 500).json({
        message: result.ok ? "Container stopped" : "Failed to stop container",
        logs: formatStepLog("Docker stop", result)
    });
});

app.post("/delete", async (req, res) => {
    const name = (req.body.name || "").trim().toLowerCase();
    if (!isValidName(name)) return res.status(400).json({ error: "Valid app name is required" });

    const apps = await readApps();
    const record = apps.find((item) => item.name === name);
    if (!record) return res.status(404).json({ error: "App not found" });

    const logs = [];
    const removeContainer = await runFile("docker", ["rm", "-f", record.containerName]);
    logs.push(formatStepLog("Docker remove container", removeContainer));

    const removeImage = await runFile("docker", ["rmi", record.imageName]);
    logs.push(formatStepLog("Docker remove image", removeImage));

    const nginxChanged = await removeNginxMapping(name);
    const nginxReload = await reloadNginxIfNeeded(nginxChanged);
    logs.push(formatStepLog(nginxChanged ? "Nginx reload" : "Nginx reload skipped", {
        command: nginxChanged ? "sudo systemctl reload nginx" : "mapping unchanged",
        ...nginxReload
    }));

    await removeAppRecord(name);
    await fs.remove(path.join(APPS_DIR, name));

    res.status(nginxReload.ok ? 200 : 500).json({
        message: nginxReload.ok ? "App deleted" : "App deleted, but Nginx reload failed",
        logs: logs.join("\n")
    });
});

app.get("/logs/:name", async (req, res) => {
    const name = (req.params.name || "").trim().toLowerCase();
    if (!isValidName(name)) return res.status(400).json({ error: "Valid app name is required" });

    const apps = await readApps();
    const record = apps.find((item) => item.name === name);
    const deployLogPath = path.join(APPS_DIR, name, "deploy.log");
    let deployLogs = "";
    let dockerLogs = "";

    if (await fs.pathExists(deployLogPath)) {
        deployLogs = await fs.readFile(deployLogPath, "utf8");
    }

    if (record) {
        const result = await runFile("docker", ["logs", "--tail", "500", record.containerName]);
        dockerLogs = formatStepLog("Docker logs", result);
    }

    res.type("text/plain").send([deployLogs, dockerLogs].filter(Boolean).join("\n"));
});

app.get("/debug", async (req, res) => {
    const appName = (req.query.app || "").trim().toLowerCase();
    if (!isValidName(appName)) return res.status(400).send("Valid app name is required");

    const logPath = path.join(APPS_DIR, appName, "deploy.log");
    try {
        const log = await fs.readFile(logPath, "utf8");
        res.send(`<pre style="background:#222;color:#eee;padding:1em;border-radius:8px;max-width:1100px;margin:2em auto;font-size:14px;white-space:pre-wrap;">${escapeHtml(log)}</pre>`);
    } catch (err) {
        res.status(404).send("No logs found for this app.");
    }
});

async function start() {
    await fs.ensureDir(APPS_DIR);
    await fs.ensureDir(UPLOADS_DIR);
    await fs.ensureFile(DB_PATH);
    if (!(await fs.readFile(DB_PATH, "utf8")).trim()) {
        await writeApps([]);
    }
    const server = http.createServer(app);
    server.on("error", (err) => {
        console.error(`Failed to start server: ${err.message}`);
        process.exit(1);
    });
    server.listen(5000, () => console.log("Mini Vercel running on port 5000"));
}

start().catch((err) => {
    console.error(err);
    process.exit(1);
});
