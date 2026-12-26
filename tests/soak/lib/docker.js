// Thin, dependency-free wrappers around the Docker CLI. All calls use
// execFile/spawn with an argument array, so Windows PowerShell and bash behave
// the same and no shell quoting is involved.

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_BUFFER = 64 * 1024 * 1024;

export class DockerUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "DockerUnavailableError";
  }
}

export async function docker(args, options = {}) {
  return execFileAsync("docker", args, {
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
    ...options,
  });
}

export async function dockerText(args, options = {}) {
  const { stdout } = await docker(args, options);
  return stdout.trim();
}

export async function assertDockerAvailable() {
  try {
    const version = await dockerText(["version", "--format", "{{.Server.Version}} {{.Server.Os}} {{.Server.Arch}}"]);
    if (!version) throw new Error("empty docker version response");
    return version;
  } catch (error) {
    const detail = (error.stderr || error.message || String(error)).trim();
    throw new DockerUnavailableError(
      "Docker is not available. Start Docker Desktop (or the Docker daemon) and retry.\n" +
        `docker version failed: ${detail}\n` +
        "The harness needs Docker only; it does not need Go or a local service.",
    );
  }
}

export async function imageExists(image) {
  try {
    await docker(["image", "inspect", image, "--format", "{{.Id}}"]);
    return true;
  } catch {
    return false;
  }
}

export async function imageId(image) {
  try {
    return await dockerText(["image", "inspect", image, "--format", "{{.Id}}"]);
  } catch {
    return null;
  }
}

// Builds the control target from REPO_ROOT. Output is streamed so a long build
// does not look like a hang. Resolves with the image id.
export async function buildImage({ image, repoRoot, stream = process.stdout }) {
  stream.write(`[soak] building ${image} (docker build --target control) ...\n`);
  await new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      ["build", "--target", "control", "-t", image, "."],
      { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    child.stdout.on("data", (chunk) => stream.write(chunk));
    child.stderr.on("data", (chunk) => stream.write(chunk));
    child.on("error", (error) =>
      reject(new Error(`could not start docker build: ${error.message}`)),
    );
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`docker build failed with exit code ${code}`));
    });
  });
  const id = await imageId(image);
  if (!id) throw new Error(`docker build finished but image ${image} is missing`);
  return id;
}

export async function inspectContainer(name) {
  try {
    const raw = await dockerText([
      "inspect",
      name,
      "--format",
      "{{.Id}}|{{.State.Status}}|{{.RestartCount}}|{{.State.StartedAt}}|{{.State.Pid}}",
    ]);
    const [id, status, restarts, startedAt, pid] = raw.split("|");
    return {
      id,
      status,
      restartCount: Number(restarts) || 0,
      startedAt,
      pid: Number(pid) || 0,
    };
  } catch {
    return null;
  }
}

// Runs a small POSIX shell probe inside the container. The image is Debian and
// runs as uid 1000, so /sys/fs/cgroup is readable and /tmp is the only writable
// location (read-only root + tmpfs). On cgroup v1 hosts the legacy fallback is
// used; memory.peak is cgroup v2 only and reported as 0 when absent.
const STATS_SCRIPT = `
G=/sys/fs/cgroup
cpu_usec=0
if [ -r "$G/cpu.stat" ]; then
  cpu_usec=$(grep -m1 '^usage_usec ' "$G/cpu.stat" | cut -d' ' -f2)
fi
if [ -z "$cpu_usec" ] || [ "$cpu_usec" = "0" ]; then
  if [ -r "$G/cpuacct/cpuacct.usage" ]; then
    cpu_usec=$(($(cat "$G/cpuacct/cpuacct.usage") / 1000))
  fi
fi
mem_current=0
[ -r "$G/memory.current" ] && mem_current=$(cat "$G/memory.current")
mem_peak=0
[ -r "$G/memory.peak" ] && mem_peak=$(cat "$G/memory.peak")
mem_max=0
[ -r "$G/memory.max" ] && mem_max=$(cat "$G/memory.max")
mem_anon=0
[ -r "$G/memory.stat" ] && mem_anon=$(grep -m1 '^anon ' "$G/memory.stat" | cut -d' ' -f2)
mem_file=0
[ -r "$G/memory.stat" ] && mem_file=$(grep -m1 '^file ' "$G/memory.stat" | cut -d' ' -f2)
oom=0
[ -r "$G/memory.events" ] && oom=$(grep -m1 '^oom ' "$G/memory.events" | cut -d' ' -f2)
pids=0
[ -r "$G/pids.current" ] && pids=$(cat "$G/pids.current")
tmp_bytes=0
if [ -d /tmp ]; then
  tmp_bytes=$(du -sb /tmp 2>/dev/null | cut -f1)
fi
home_bytes=0
if [ -d /home/audiocontrol ]; then
  home_bytes=$(du -sb /home/audiocontrol 2>/dev/null | cut -f1)
fi
echo "cpu_usec=$cpu_usec"
echo "pids=$pids"
echo "mem_current=$mem_current"
echo "mem_peak=$mem_peak"
echo "mem_max=$mem_max"
echo "mem_anon=$mem_anon"
echo "mem_file=$mem_file"
echo "oom=$oom"
echo "tmp_bytes=$tmp_bytes"
echo "home_bytes=$home_bytes"
`;

function parseProbe(stdout) {
  const result = {};
  for (const line of stdout.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const raw = line.slice(eq + 1).trim();
    result[key] = /^\d+$/.test(raw) ? Number(raw) : 0;
  }
  return result;
}

export async function sampleContainer(name) {
  const [probeResult, state] = await Promise.allSettled([
    docker(["exec", name, "sh", "-c", STATS_SCRIPT]),
    inspectContainer(name),
  ]);

  const probe =
    probeResult.status === "fulfilled"
      ? parseProbe(probeResult.value.stdout)
      : {};
  const container = state.status === "fulfilled" ? state.value : null;

  return {
    available: probeResult.status === "fulfilled",
    cpuUsec: probe.cpu_usec || 0,
    pids: probe.pids || 0,
    memCurrent: probe.mem_current || 0,
    memPeak: probe.mem_peak || 0,
    memMax: probe.mem_max || 0,
    memAnon: probe.mem_anon || 0,
    memFile: probe.mem_file || 0,
    oom: probe.oom || 0,
    tmpBytes: probe.tmp_bytes || 0,
    homeBytes: probe.home_bytes || 0,
    container,
  };
}

// Returns the number of log bytes emitted since `sinceMs` (approximate: Docker
// rotates logs, and the json-file driver is per-container). Reading incrementally
// avoids re-reading the whole log every sample.
export async function logsSince(name, sinceMs) {
  const iso = new Date(sinceMs).toISOString();
  try {
    const { stdout, stderr } = await docker([
      "logs",
      "--since",
      iso,
      name,
    ]);
    return Buffer.byteLength(stdout || "") + Buffer.byteLength(stderr || "");
  } catch {
    return null;
  }
}

export async function runContainer({ config, port, token, image }) {
  const args = [
    "run",
    "-d",
    "--name",
    config.containerName,
    "--label",
    "audio-share-soak=1",
    "-p",
    `127.0.0.1:${port}:8090`,
    "--init",
    "--read-only",
    "--tmpfs",
    `/tmp:size=${config.container.tmpfsSize}`,
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(config.container.pidsLimit),
    "--memory",
    config.container.memory,
    "--cpus",
    config.container.cpus,
    "--log-driver",
    "json-file",
    "--log-opt",
    "max-size=10m",
    "--log-opt",
    "max-file=3",
    "-e",
    `APP_ENV=${config.container.env}`,
    "-e",
    "CONTROL_ADDR=0.0.0.0:8090",
    "-e",
    "CONTROL_PROVIDER=mock",
    "-e",
    "AUDIO_SOURCE=synthetic",
    "-e",
    "CONTROL_TOKEN",
    "-e",
    `SESSION_TTL=${config.sessionTtl}`,
    "-e",
    "LOG_LEVEL=info",
    image,
  ];
  // Pass the token through the Docker CLI's environment, not argv, so it is
  // not visible in the host process list.
  return dockerText(args, {
    env: { ...process.env, CONTROL_TOKEN: token },
  });
}

export async function removeContainer(name) {
  try {
    // Never remove a container this harness did not create, even if a name is
    // misconfigured. The label is added by runContainer.
    const label = await dockerText([
      "inspect",
      name,
      "--format",
      '{{index .Config.Labels "audio-share-soak"}}',
    ]);
    if (label !== "1") return false;
    await docker(["rm", "-f", name]);
    return true;
  } catch {
    return false;
  }
}

export async function restartContainer(name) {
  const started = Date.now();
  await docker(["restart", name]);
  return Date.now() - started;
}

export async function stopContainer(name) {
  const started = Date.now();
  await docker(["stop", name]);
  return Date.now() - started;
}

export async function killContainer(name) {
  const started = Date.now();
  await docker(["kill", name]);
  return Date.now() - started;
}

export async function startContainer(name) {
  const started = Date.now();
  await docker(["start", name]);
  return Date.now() - started;
}

export async function containerLogTail(name, lines = 80) {
  try {
    const { stdout, stderr } = await docker(["logs", "--tail", String(lines), name]);
    return (stdout + stderr).trim();
  } catch {
    return "";
  }
}
