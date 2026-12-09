// Quartz's ACP form handling for Herdr Chat 0.7.0's Agy adapter.
const SKIP = Symbol("skip optional elicitation field");
const EMPTY_ARRAY = Symbol("submit empty array");

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === "string" && value.trim() ? value.trim() : null;

function uniqueLabel(label, used) {
  const base = label || "(empty)";
  let candidate = base;
  for (let suffix = 2; used.has(candidate); suffix++) candidate = `${base} (${suffix})`;
  used.add(candidate);
  return candidate;
}

function enumChoices(schema, used) {
  const hasEnum = Array.isArray(schema.enum);
  const hasOneOf = Array.isArray(schema.oneOf);
  if (schema.enum != null && !hasEnum || schema.oneOf != null && !hasOneOf) return null;
  if (hasEnum && hasOneOf) return null;
  if (hasEnum) {
    if (!schema.enum.every((value) => typeof value === "string")) return null;
    return schema.enum.map((value) => ({ value, label: uniqueLabel(value, used) }));
  }
  if (hasOneOf) {
    const entries = [];
    for (const option of schema.oneOf) {
      if (!isRecord(option) || typeof option.const !== "string") return null;
      const label = uniqueLabel(nonEmptyString(option.title) ?? option.const, used);
      entries.push({
        value: option.const,
        label,
        ...(nonEmptyString(option.description) ? { description: option.description } : {}),
      });
    }
    return entries;
  }
  return [];
}

function arrayChoices(schema, used) {
  const items = schema.items;
  if (!isRecord(items)) return null;
  if (items.enum != null && !Array.isArray(items.enum) || items.anyOf != null && !Array.isArray(items.anyOf)) return null;
  if (Array.isArray(items.enum)) {
    if (!items.enum.every((value) => typeof value === "string")) return null;
    return items.enum.map((value) => ({ value, label: uniqueLabel(value, used) }));
  }
  if (Array.isArray(items.anyOf)) {
    const entries = [];
    for (const option of items.anyOf) {
      if (!isRecord(option) || typeof option.const !== "string") return null;
      const label = uniqueLabel(nonEmptyString(option.title) ?? option.const, used);
      entries.push({
        value: option.const,
        label,
        ...(nonEmptyString(option.description) ? { description: option.description } : {}),
      });
    }
    return entries;
  }
  return null;
}

function constraintHints(field, required) {
  const hints = [];
  if (!required) hints.push("Optional; choose Skip to leave blank.");
  if (field.type === "number" || field.type === "integer") {
    if (typeof field.minimum === "number") hints.push(`Minimum ${field.minimum}.`);
    if (typeof field.maximum === "number") hints.push(`Maximum ${field.maximum}.`);
  } else if (field.type === "array") {
    if (Number.isInteger(field.minItems)) hints.push(`Choose at least ${field.minItems}.`);
    if (Number.isInteger(field.maxItems)) hints.push(`Choose at most ${field.maxItems}.`);
  }
  return hints;
}

function buildField(key, schema, index, required, otherKey = null) {
  if (!isRecord(schema) || typeof schema.type !== "string") return null;
  const options = [];
  const valueByLabel = new Map();
  const usedLabels = new Set();
  let kind;
  let multiSelect = false;
  let allowOther = false;
  let entries = [];

  switch (schema.type) {
    case "string": {
      entries = enumChoices(schema, usedLabels);
      if (entries === null) return null;
      const constrained = Array.isArray(schema.enum) || Array.isArray(schema.oneOf);
      kind = constrained ? "string-enum" : "string";
      if (constrained && required && entries.length === 0) return null;
      allowOther = !constrained || Boolean(otherKey);
      break;
    }
    case "number":
    case "integer":
      kind = schema.type;
      allowOther = true;
      if (typeof schema.minimum === "number" && typeof schema.maximum === "number" && schema.minimum > schema.maximum) return null;
      break;
    case "boolean":
      kind = "boolean";
      entries = [
        { value: true, label: uniqueLabel("Yes", usedLabels) },
        { value: false, label: uniqueLabel("No", usedLabels) },
      ];
      break;
    case "array":
      kind = "array";
      multiSelect = true;
      entries = arrayChoices(schema, usedLabels);
      if (entries === null) return null;
      if (required && entries.length === 0 && (schema.minItems ?? 0) > 0) return null;
      if (typeof schema.minItems === "number" && typeof schema.maxItems === "number" && schema.minItems > schema.maxItems) return null;
      allowOther = Boolean(otherKey);
      if ((schema.minItems ?? 0) === 0) {
        const label = uniqueLabel("No selections", usedLabels);
        entries.push({ value: EMPTY_ARRAY, label, description: "Submit an empty list." });
      }
      break;
    default:
      return null;
  }

  for (const entry of entries) {
    options.push({ label: entry.label, ...(entry.description ? { description: entry.description } : {}) });
    valueByLabel.set(entry.label, entry.value);
  }
  const skipLabel = required ? null : uniqueLabel("Skip", usedLabels);
  if (skipLabel) {
    options.push({ label: skipLabel, description: "Leave this field unanswered." });
    valueByLabel.set(skipLabel, SKIP);
  }
  const hints = constraintHints(schema, required);
  const description = nonEmptyString(schema.description) ?? nonEmptyString(schema.title) ?? key;
  const question = [description, ...hints].join("\n");
  return {
    question: {
      id: `agy-field-${index}`,
      header: nonEmptyString(schema.title) ?? key,
      question,
      options,
      multiSelect,
      allowOther,
    },
    field: { key, kind, required, schema, valueByLabel, skipLabel, otherKey },
  };
}

function choiceSchema(schema) {
  return isRecord(schema) && (
    schema.type === "string" && (Array.isArray(schema.enum) || Array.isArray(schema.oneOf)
      || schema.enum != null || schema.oneOf != null)
    || schema.type === "array" && isRecord(schema.items) && (
      Array.isArray(schema.items.enum) || Array.isArray(schema.items.anyOf)
      || schema.items.enum != null || schema.items.anyOf != null
    )
  );
}

function buildForm(params) {
  if (!isRecord(params) || params.mode !== "form") return { error: `unsupported elicitation mode "${params?.mode ?? "unknown"}"` };
  const schema = params.requestedSchema;
  if (!isRecord(schema) || schema.type && schema.type !== "object" || !isRecord(schema.properties ?? {})) {
    return { error: "unsupported form schema" };
  }
  const properties = schema.properties ?? {};
  const requiredNames = new Set(Array.isArray(schema.required) ? schema.required.filter((name) => typeof name === "string") : []);
  for (const name of requiredNames) if (!Object.hasOwn(properties, name)) return { error: "form requires an unknown field" };
  const companionByKey = new Map();
  const consumedCompanions = new Set();
  for (const [key, field] of Object.entries(properties)) {
    const otherKey = `${key}_other`;
    const other = properties[otherKey];
    if (choiceSchema(field) && isRecord(other) && other.type === "string"
      && other.enum == null && other.oneOf == null
      && !requiredNames.has(otherKey)) {
      companionByKey.set(key, otherKey);
      consumedCompanions.add(otherKey);
    }
  }
  const questions = [];
  const fields = new Map();
  for (const [key, value] of Object.entries(properties)) {
    if (consumedCompanions.has(key)) continue;
    const otherKey = companionByKey.get(key) ?? null;
    const built = buildField(key, value, questions.length, requiredNames.has(key), otherKey);
    if (!built) return { error: `unsupported form field "${key}" (${value?.type ?? "unknown"})` };
    questions.push(built.question);
    fields.set(built.question.id, built.field);
  }
  return { questions, fields };
}

function numberValue(field, raw) {
  if (typeof raw !== "string" || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) return { error: "must be a number" };
  const value = Number(raw);
  if (!Number.isFinite(value)) return { error: "must be a finite number" };
  if (field.kind === "integer" && !Number.isInteger(value)) return { error: "must be a whole number" };
  if (typeof field.schema.minimum === "number" && value < field.schema.minimum) return { error: `must be at least ${field.schema.minimum}` };
  if (typeof field.schema.maximum === "number" && value > field.schema.maximum) return { error: `must be at most ${field.schema.maximum}` };
  return { value };
}

function formContent(open, answers) {
  if (!isRecord(answers)) return { error: "the answer was not a form response" };
  for (const id of Object.keys(answers)) if (!open.fields.has(id)) return { error: "the answer included an unknown form field" };
  const content = {};
  const setContent = (key, value) => Object.defineProperty(content, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
  for (const [id, field] of open.fields) {
    if (!Object.hasOwn(answers, id)) {
      if (field.required) return { error: `the required field "${field.key}" was unanswered` };
      continue;
    }
    const answer = answers[id];
    if (field.kind === "string-enum") {
      if (typeof answer !== "string") return { error: `the choice for "${field.key}" was not one of its options` };
      if (field.valueByLabel.has(answer)) {
        const value = field.valueByLabel.get(answer);
        if (value === SKIP) continue;
        setContent(field.key, value);
      } else if (field.otherKey && answer.trim()) {
        if (field.required) return { error: `the required choice for "${field.key}" was unanswered` };
        setContent(field.otherKey, answer);
      } else return { error: `the choice for "${field.key}" was not one of its options` };
      continue;
    }
    if (field.skipLabel && answer === field.skipLabel) continue;
    if (field.kind === "boolean") {
      if (typeof answer !== "string" || !field.valueByLabel.has(answer)) return { error: `the choice for "${field.key}" was not one of its options` };
      const value = field.valueByLabel.get(answer);
      if (value !== SKIP) setContent(field.key, value);
      continue;
    }
    if (field.kind === "array") {
      if (!Array.isArray(answer) || !answer.every((value) => typeof value === "string")) return { error: `the choices for "${field.key}" were not valid options` };
      const writeIns = answer.filter((value) => !field.valueByLabel.has(value));
      if (writeIns.length && (!field.otherKey || writeIns.length > 1)) return { error: `the choices for "${field.key}" were not valid options` };
      const selected = answer.filter((value) => field.valueByLabel.has(value)).map((value) => field.valueByLabel.get(value));
      const skipped = selected.includes(SKIP);
      if (skipped && (selected.length > 1 || writeIns.length)) return { error: `choose either Skip or values for "${field.key}"` };
      if (skipped) continue;
      const emptyArray = selected.includes(EMPTY_ARRAY);
      if (emptyArray && (selected.length > 1 || writeIns.length)) return { error: `choose either No selections or values for "${field.key}"` };
      const values = selected.filter((value) => value !== EMPTY_ARRAY);
      if (!emptyArray && typeof field.schema.minItems === "number" && values.length < field.schema.minItems) return { error: `choose at least ${field.schema.minItems} values for "${field.key}"` };
      if (typeof field.schema.maxItems === "number" && values.length > field.schema.maxItems) return { error: `choose at most ${field.schema.maxItems} values for "${field.key}"` };
      if (values.length || emptyArray || field.required && !writeIns.length) setContent(field.key, values);
      if (writeIns.length) {
        setContent(field.otherKey, writeIns[0]);
      }
      continue;
    }
    if (typeof answer !== "string") return { error: `the answer for "${field.key}" must be text` };
    const value = field.kind === "number" || field.kind === "integer" ? numberValue(field, answer) : { value: answer };
    if (value.error) return { error: `${field.key} ${value.error}` };
    setContent(field.key, value.value);
  }
  return { content };
}

function decline(rpcId, respond, emit, detail) {
  respond(rpcId, { action: "decline" });
  emit({
    type: "notice",
    level: "warning",
    source: "host",
    text: `Antigravity's elicitation was declined: ${detail}.`,
  });
}

export function handleAgyElicitationRequest(rpcId, params, asks, { respond, emit }) {
  const form = buildForm(params);
  if (form.error) {
    decline(rpcId, respond, emit, form.error);
    return null;
  }
  const id = `agy-elicitation-${String(rpcId)}`;
  const message = nonEmptyString(params.message) ?? "needs input";
  const ask = {
    id,
    kind: "questions",
    title: `Antigravity: ${message}`,
    questions: form.questions,
  };
  asks.set(id, { kind: "elicitation", rpcId, fields: form.fields });
  emit({ type: "ask", ask });
  return id;
}

export function answerAgyElicitation(askId, answer, asks, { respond, emit }) {
  const open = asks.get(askId);
  if (!open || open.kind !== "elicitation") return false;
  asks.delete(askId);
  if (answer?.cancelled === true) {
    respond(open.rpcId, { action: "cancel" });
    return true;
  }
  const result = formContent(open, answer?.answers);
  if (result.error) {
    decline(open.rpcId, respond, emit, result.error);
    return true;
  }
  respond(open.rpcId, { action: "accept", content: result.content });
  return true;
}
