/**
 * Rule-condition validation and comparison helpers for the alerting module.
 * Split out of alerts.service.ts; pure functions only.
 */

export function validateCondition(cond: Record<string, unknown>): void {
  const type = String(cond.type ?? '');
  if (!['metric', 'device', 'storage', 'docker'].includes(type)) {
    throw Object.assign(new Error('condition.type must be metric|device|storage|docker'), { statusCode: 400 });
  }
  if (type === 'metric' || type === 'docker') {
    const hostId = Number(cond.hostId);
    if (!hostId) throw Object.assign(new Error('condition.hostId is required'), { statusCode: 400 });
  }
  if (type === 'metric' && typeof cond.metric !== 'string') {
    throw Object.assign(new Error('condition.metric is required'), { statusCode: 400 });
  }
  if ((type === 'metric' || type === 'storage') && cond.threshold === undefined) {
    throw Object.assign(new Error('condition.threshold is required'), { statusCode: 400 });
  }
  if (!['>', '<', '>=', '<=', '==', '!=', 'gt', 'lt', 'gte', 'lte', 'eq', 'neq'].includes(String(cond.op ?? '>'))) {
    throw Object.assign(new Error('invalid condition.op'), { statusCode: 400 });
  }
}

export function compare(value: number, op: string, threshold: number): boolean {
  // Accept both symbolic ('>') and word ('gt') operators.
  switch (op) {
    case '>':
    case 'gt':
      return value > threshold;
    case '<':
    case 'lt':
      return value < threshold;
    case '>=':
    case 'gte':
      return value >= threshold;
    case '<=':
    case 'lte':
      return value <= threshold;
    case '==':
    case 'eq':
      return value === threshold;
    case '!=':
    case 'neq':
      return value !== threshold;
    default:
      return false;
  }
}

export function labelsMatch(actual: Record<string, string>, expected?: Record<string, unknown>): boolean {
  if (!expected) return true;
  return Object.entries(expected).every(([k, v]) => actual[k] === String(v));
}
