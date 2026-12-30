// The part of node:assert/strict the storage contract uses, for the browser.
function same(a, b) {

    if (Object.is(a, b)) {
        return true;
    }

    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null ||
        Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) {
        return false;
    }

    const keys = Object.keys(a);

    return keys.length === Object.keys(b).length &&
        keys.every(key => Object.hasOwn(b, key) && same(a[key], b[key]));
}

function check(passed, message) {
    if (!passed) {
        throw new Error(message);
    }
}

const show = (value) => JSON.stringify(value) ?? String(value);

export default {
    ok: (value, message = "not truthy") => check(value, message),
    equal: (a, b, message = `${show(a)} is not ${show(b)}`) => check(Object.is(a, b), message),
    deepEqual: (a, b, message = `${show(a)} is not ${show(b)}`) => check(same(a, b), message),
    async rejects(promise) {
        check(await promise.then(() => false, () => true), "did not reject");
    },
};
