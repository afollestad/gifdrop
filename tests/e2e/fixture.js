// Loads a generated video as a File, as the app gets from a drop or the file picker.

export class MissingFixtureError extends Error {
    name = 'MissingFixtureError';
}

// A missing file's error page would otherwise pass for a video this browser can't open.
export async function loadFixture(name, type) {
    const response = await fetch(`/tests/fixtures/${name}`);
    if (!response.ok) throw new MissingFixtureError(`No ${name}, which \`npm run fixtures\` makes`);
    const blob = await response.blob();
    return new File([blob], name, { type: type ?? blob.type });
}

// Whether a case may end this way without failing. `browser` is the runner's name for it.
export function mayGoWithout(testCase, error, browser) {
    if (error instanceof MissingFixtureError) return Boolean(testCase.appleFixture);
    return Boolean(testCase.optionalIn?.includes(browser)) && error.name === 'VideoLoadError' && ['undecodable', 'timeout'].includes(error.reason);
}
