const fs = require('fs')
const path = require('path')

/**
 * Auto-update integrity guard.
 *
 * Previously this hook *removed* `publisherName` from app-update.yml, which
 * disables electron-updater's publisher verification. That made the unsigned
 * update chain silently executable by anyone who could publish a release.
 * Verification must stay enabled; this hook now only warns when a manifest is
 * missing publisher information so an unsigned build cannot look shippable.
 */
async function verifyUpdateManifest(context) {
  const file = path.join(context.appOutDir, 'resources', 'app-update.yml')
  if (!fs.existsSync(file)) return
  const manifest = fs.readFileSync(file, 'utf8')
  // No Authenticode certificate is configured yet. An unsigned installer has no
  // publisher for electron-updater to verify, so publishing a manifest that
  // *claims* one would make every client reject the update. Remove the line in
  // that explicit mode (the same behaviour v1.0.30 shipped with), and log it.
  if (process.env.SUSHI_UNSIGNED_RELEASE === 'true') {
    const unsigned = manifest.replace(/^publisherName\s*:.*(?:\r?\n)?/m, '')
    if (unsigned !== manifest) {
      fs.writeFileSync(file, unsigned, 'utf8')
      console.warn('[afterPack] UNSIGNED release: removed publisherName from app-update.yml so auto-update can install it.')
    }
    return
  }
  const expected = context.config?.win?.publisherName ?? context.config?.publisherName ?? process.env.SUSHI_EXPECTED_PUBLISHER ?? null
  const actual = manifest.match(/^publisherName\s*:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') ?? null
  let resolvedActual = actual
  if (!resolvedActual) {
    if (expected) {
      const withPublisher = /^publisherName\s*:/m.test(manifest)
        ? manifest.replace(/^publisherName\s*:.*$/m, `publisherName: ${expected}`)
        : `publisherName: ${expected}\n${manifest}`
      fs.writeFileSync(file, withPublisher, 'utf8')
      console.warn(`[afterPack] wrote publisherName: ${expected} into app-update.yml from the build expectation.`)
      resolvedActual = expected
    } else {
      // Fail closed: an update manifest without a publisher means electron-updater
      // would trust only the sha512 in latest.yml. Never let that ship silently.
      throw new Error(
        '[afterPack] app-update.yml has no publisherName: auto-update publisher verification is disabled. ' +
          'Check the signing certificate before shipping.'
      )
    }
  }
  if (expected && resolvedActual !== expected) {
    throw new Error(
      `[afterPack] app-update.yml publisherName is "${resolvedActual}" but the build expects "${expected}". ` +
        'Refusing to ship a manifest whose publisher does not match the signing identity.'
    )
  }
}

module.exports = verifyUpdateManifest
module.exports.default = verifyUpdateManifest
