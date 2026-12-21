// A small, read-only check of observable settings. Missing access is never a pass.
export const policyEnvironment = 'invaria-policy'
export const reviewFlag = 'INVARIA_POLICY_REVIEW_ENABLED'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const positive = value => Number.isSafeInteger(value) && value > 0
const bool = value => typeof value === 'boolean' ? value : undefined
const status = value => value === true ? 'observed' : value === false ? 'missing' : 'unknown'

// One complete source must satisfy each condition. In particular, do not
// join a context, an App binding and a strict update requirement across rules.
function any(items, test) {
  if (!Array.isArray(items)) return undefined
  const results = items.map(test)
  return results.includes(true) ? true : results.includes(undefined) ? undefined : false
}
function all(...values) {
  return values.includes(false) ? false : values.includes(undefined) ? undefined : true
}
function checks(settings, classic, expected) {
  if (!record(settings)) return undefined
  const list = classic ? settings.checks : settings.required_status_checks
  const strict = classic ? settings.strict : settings.strict_required_status_checks_policy
  const bound = any(list, item => {
    if (typeof item?.context !== 'string') return undefined
    const id = classic ? item.app_id : item.integration_id
    return item.context === expected.context && positive(id) && id === expected.appId
  })
  return all(bool(strict), bound)
}
function reviews(settings, classic) {
  if (!record(settings)) return undefined
  const owners = classic ? settings.require_code_owner_reviews : settings.require_code_owner_review
  const count = settings.required_approving_review_count
  const dismiss = classic ? settings.dismiss_stale_reviews : settings.dismiss_stale_reviews_on_push
  return all(bool(owners), bool(dismiss),
    Number.isSafeInteger(count) ? positive(count) : undefined)
}
function reviewers(env) {
  if (env === null) return false
  if (env?.name !== policyEnvironment) return undefined
  return any(env.protection_rules, rule => {
    if (typeof rule?.type !== 'string') return undefined
    if (rule.type !== 'required_reviewers') return false
    return all(bool(rule.prevent_self_review), any(rule.reviewers,
      item => ['User','Team'].includes(item?.type) && positive(item?.reviewer?.id)))
  })
}

export function inspectPolicy({branch, rules, classic, environment, flag}, expected) {
  const protectedBranch = bool(branch?.protected)
  function covered(type, legacyKey, test) {
    if (protectedBranch === false) return false
    const active = any(rules, rule => {
      if (typeof rule?.type !== 'string') return undefined
      return rule.type === type && test(rule.parameters, false, expected)
    })
    const legacy = !record(classic) ? undefined : classic[legacyKey] == null
      ? false : test(classic[legacyKey], true, expected)
    return any([active, legacy], value => value)
  }
  const enabled = environment === null || flag === null ? false :
    flag?.name === reviewFlag && typeof flag.value === 'string' ? flag.value === 'true' : undefined
  const results = {
    branchProtected: protectedBranch,
    requiredCheck: covered('required_status_checks','required_status_checks',checks),
    ownerReview: covered('pull_request','required_pull_request_reviews',reviews),
    policyReviewers: reviewers(environment),
    policyFlag: enabled
  }
  const items = Object.entries(results).map(([id,value]) => ({id,status:status(value)}))
  const exit = items.some(c => c.status === 'missing') ? 1 : items.some(c => c.status === 'unknown') ? 2 : 0
  return {status:['observed','missing','unknown'][exit],exit,checks:items}
}
