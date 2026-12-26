// Works out how long a conversion has left from the pace of its steps so far. The first step
// and the slowest after it don't count, since they can hold long waits that rarely repeat: for
// earlier capture work, for the worker to start, or for a jump that lands inside one long
// still frame. Times are in milliseconds, as `performance.now()` gives them.
const MIN_SAMPLE_MS = 1000;

export class TimeLeft {
    #steps = 0;
    #stepBegan = 0;
    #pausedAt = 0;
    #elapsed = 0;
    #slowest = 0;

    // Call as each step finishes.
    step(now) {
        if (this.#steps > 0) {
            const took = now - this.#stepBegan;
            this.#elapsed += took;
            this.#slowest = Math.max(this.#slowest, took);
        }
        this.#steps++;
        this.#stepBegan = now;
    }

    pause(now) {
        this.#pausedAt = now;
    }

    resume(now) {
        this.#stepBegan += now - this.#pausedAt;
    }

    // In whole seconds for the `remaining` steps, or null while there's too little to go by.
    seconds(remaining) {
        const sample = this.#elapsed - this.#slowest;
        if (sample < MIN_SAMPLE_MS) return null;
        return Math.ceil(sample / (this.#steps - 2) * remaining / 1000);
    }
}
