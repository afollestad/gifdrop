// Opens a URL in a browser on whichever OS this runs on, and resolves with a function
// that closes it. Set CHROME_PATH or FIREFOX_PATH to use a specific binary.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const CHROME_PATHS = {
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    linux: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
    win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
};

const FIREFOX_PATHS = {
    darwin: ['/Applications/Firefox.app/Contents/MacOS/firefox'],
    linux: ['firefox'],
    win32: ['C:\\Program Files\\Mozilla Firefox\\firefox.exe'],
};

const OPEN_URL_ATTEMPTS = 4;
const SETTLED_LOAD_PER_CORE = 20;
const SETTLE_CHECK_MS = 10 * 1000;
const SETTLE_LIMIT_MS = 10 * 60 * 1000;

const FIREFOX_PREFS = `
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
`;

function isAvailable(path) {
    if (isAbsolute(path)) return existsSync(path);
    return spawnSync('which', [path], { stdio: 'ignore' }).status === 0;
}

function findBinary(name, override, candidates) {
    const found = [override, ...(candidates[process.platform] ?? [])].find((path) => path && isAvailable(path));
    if (!found) throw new Error(`${name} wasn't found. Set its path in the environment.`);
    return found;
}

function spawnWithProfile(binary, args, prepareProfile) {
    const profile = mkdtempSync(join(tmpdir(), 'gifdrop-browser-'));
    prepareProfile?.(profile);
    const child = spawn(binary, args(profile), { stdio: 'ignore' });
    return () => {
        child.kill();
        // The browser can still be writing as it exits, and a leftover temp folder
        // shouldn't fail a run that passed.
        try {
            rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
        } catch (error) {
            console.warn(`Couldn't remove ${profile}: ${error.message}`);
        }
    };
}

function openChrome(url) {
    const binary = findBinary('Chrome', process.env.CHROME_PATH, CHROME_PATHS);
    // CI runners can't start Chrome's sandbox.
    const sandbox = process.env.CI ? ['--no-sandbox'] : [];
    return spawnWithProfile(binary, (profile) => ['--headless=new', ...sandbox, `--user-data-dir=${profile}`, '--no-first-run', url]);
}

function openFirefox(url) {
    const binary = findBinary('Firefox', process.env.FIREFOX_PATH, FIREFOX_PATHS);
    return spawnWithProfile(
        binary,
        (profile) => ['--headless', '--no-remote', '--profile', profile, url],
        (profile) => writeFileSync(join(profile, 'user.js'), FIREFOX_PREFS),
    );
}

function openSafari(url) {
    execFileSync('open', ['-a', 'Safari', url]);
    return () => {};
}

// Takes the newest iOS runtime's first iPhone, unless told which simulator to use.
function findSimulator() {
    const { devices } = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { encoding: 'utf8' }));
    const runtimes = Object.keys(devices).filter((runtime) => runtime.includes('iOS')).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const runtime of runtimes) {
        const iPhone = devices[runtime].find((device) => device.name.startsWith('iPhone'));
        if (iPhone) return iPhone.udid;
    }
    throw new Error('No iPhone simulator is available.');
}

// Reports what the command said, rather than Node's dump of its output as bytes.
function simctl(...args) {
    const run = spawnSync('xcrun', ['simctl', ...args], { encoding: 'utf8' });
    if (run.status !== 0) throw new Error(`simctl ${args[0]} failed: ${run.stderr.trim()}`);
}

function isBooted(udid) {
    const { devices } = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], { encoding: 'utf8' }));
    return Object.values(devices).flat().some((device) => device.udid === udid);
}

// Booting a simulator can keep a CI runner too busy for minutes to open or draw a page, and
// some never settle (actions/runner-images#15553).
async function waitToSettle() {
    const load = () => Math.round(loadavg()[0]);
    const began = Date.now();
    console.log(`Waiting for the simulator to settle, with the load at ${load()}`);
    while (load() / availableParallelism() > SETTLED_LOAD_PER_CORE && Date.now() - began < SETTLE_LIMIT_MS) {
        await wait(SETTLE_CHECK_MS);
    }
    console.log(`Waited ${Math.round((Date.now() - began) / 1000)}s, and the load is now ${load()}`);
}

async function openIosSimulator(url, requestedUdid) {
    const udid = requestedUdid ?? findSimulator();
    const wasBooted = isBooted(udid);
    // Boots it if needed, since an idle simulator can shut itself down.
    simctl('bootstatus', udid, '-b');
    if (process.env.CI && !wasBooted) await waitToSettle();
    // A simulator that has only just booted can time out on this, as CI runners' do.
    for (let attempt = 1; ; attempt++) {
        try {
            simctl('openurl', udid, url);
            return () => {};
        } catch (error) {
            if (attempt === OPEN_URL_ATTEMPTS) throw error;
            console.warn(`Retrying: ${error.message}`);
        }
    }
}

// `spec` is chrome, firefox, safari, ios, or ios=<simulator udid>.
export async function openBrowser(spec, url) {
    const [name, detail] = spec.split('=');
    switch (name) {
        case 'chrome': return openChrome(url);
        case 'firefox': return openFirefox(url);
        case 'safari': return openSafari(url);
        case 'ios': return openIosSimulator(url, detail);
        default: throw new Error(`Unknown browser ${spec}`);
    }
}
