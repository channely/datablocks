const MAX_TRACKED_LABELS = 100;
const MAX_TRACKED_LABEL_LENGTH = 256;

export function createTextProfile() {
  return {
    length: { short: 0, medium: 0, long: 0, extraLong: 0 },
    empty: 0,
    labels: new Map(),
    otherLabels: 0,
    redactions: { email: 0, phone: 0 },
  };
}

export function addToTextProfile(profile, row, template) {
  const length = row.input.length;
  const bucket =
    length <= 128 ? "short" : length <= 512 ? "medium" : length <= 2048 ? "long" : "extraLong";
  profile.length[bucket] += 1;
  if (!row.input.trim() || !row.target.trim()) profile.empty += 1;
  profile.redactions.email += row.redactions.email;
  profile.redactions.phone += row.redactions.phone;
  if (template !== "classification" || !row.target) return;

  const current = profile.labels.get(row.target);
  if (current !== undefined) {
    profile.labels.set(row.target, current + 1);
  } else if (
    profile.labels.size < MAX_TRACKED_LABELS &&
    row.target.length <= MAX_TRACKED_LABEL_LENGTH
  ) {
    profile.labels.set(row.target, 1);
  } else {
    profile.otherLabels += 1;
  }
}

export function orderedLabels(profile) {
  return Array.from(profile.labels, ([label, count]) => ({ label, count })).sort(
    (a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN"),
  );
}

export function mappedFields(project, mapping) {
  const fields =
    project.template === "classification"
      ? ["text", "label", "group"]
      : ["user", "context", "assistant", "system", "messages", "group"];
  const mapped = fields
    .filter((field) => typeof mapping[field] === "string" && mapping[field])
    .map((field) => ({ field, column: mapping[field], count: 0 }));
  return mapped.length > 0
    ? mapped.filter(
        (entry, index) => mapped.findIndex(({ column }) => column === entry.column) === index,
      )
    : project.columns.slice(0, 12).map((column) => ({ field: column, column, count: 0 }));
}

export function isMissing(value) {
  return (
    value == null ||
    (typeof value === "string" && !value.trim()) ||
    (Array.isArray(value) && value.length === 0)
  );
}
