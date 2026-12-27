/**
 * Root bundle entry. The installed plugins are declared as subpath rows
 * (./memory and ./tidy) in cordis.patch.yml; this module is only a valid
 * root export for the package manifest.
 */
export const name = 'workspace-plugins'

export function apply() {
  // Both Host plugins are mounted from subpath rows.
}
