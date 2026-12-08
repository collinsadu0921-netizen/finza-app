// Test-only shim for the `server-only` marker package.
// The published package is a marker that throws in the default export; Next.js
// maps it to empty.js under the react-server condition. Jest needs the same
// no-op behaviour so server route modules can be imported in tests.
module.exports = {}
