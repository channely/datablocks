const MAX_TRACKED_LABELS = 100;
const MAX_TRACKED_LABEL_LENGTH = 256;
const REDACTION_FIELDS = ["email", "phone", "ipv4", "credentials"];
const PROFILE_FIELDS = {
  sft: ["user", "context", "assistant", "system", "messages", "group"],
  classification: ["text", "label", "group"],
  preference: ["prompt", "chosen", "rejected", "group"],
};

export function createTextProfile() {
  return {
    length: { short: 0, medium: 0, long: 0, extraLong: 0 },
    empty: 0,
    labels: new Map(),
    otherLabels: 0,
    redactions: { email: 0, phone: 0, ipv4: 0, credentials: 0 },
  };
}

export function addToTextProfile(profile, row, template) {
  const length = row.input.length;
  const bucket =
    length <= 128 ? "short" : length <= 512 ? "medium" : length <= 2048 ? "long" : "extraLong";
  profile.length[bucket] += 1;
  if (
    !row.input.trim() ||
    !row.target.trim() ||
    (template === "preference" && !row.rejectedText?.trim())
  ) {
    profile.empty += 1;
  }
  for (const key of REDACTION_FIELDS) {
    profile.redactions[key] += row.redactions?.[key] ?? 0;
  }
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
  const fields = PROFILE_FIELDS[project.template] ?? PROFILE_FIELDS.sft;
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
