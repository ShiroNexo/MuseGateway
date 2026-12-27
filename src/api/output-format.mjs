import { httpError } from "./http.mjs";
import { schemaValidator } from "./schema-validator.mjs";

export function prepareOutputFormat(spec, field) {
    if (spec === undefined || spec === null) return null;
    if (typeof spec !== "object" || Array.isArray(spec))
        throw httpError(400, field + " must be an object", "invalid_response_format");
    if (spec.type === "text") return null;
    if (spec.type === "json_object")
        return {
            type: "json_object",
            instruction: "For the final answer in this turn, return exactly one JSON object with no Markdown or surrounding prose.",
        };
    if (spec.type !== "json_schema")
        throw httpError(400, field + " must have type text, json_object, or json_schema", "invalid_response_format");
    const config = field === "response_format" ? spec.json_schema : spec;
    const schema = config?.schema;
    if (typeof schema !== "boolean" && (!schema || typeof schema !== "object" || Array.isArray(schema)))
        throw httpError(400, field + " requires a valid JSON Schema", "invalid_response_schema");
    let validate;
    try {
        validate = schemaValidator(schema);
    } catch {
        throw httpError(400, field + " has an invalid or unsupported JSON Schema", "invalid_response_schema");
    }
    return {
        type: "json_schema",
        validate,
        instruction: "For the final answer in this turn, return exactly one JSON value matching this schema with no Markdown or surrounding prose:\n" + JSON.stringify(schema),
    };
}

export function turnInstructions(policy, format) {
    return [policy.instruction, format?.instruction].filter(Boolean).join("\n\n");
}

export function parseOutputJson(text) {
    const trimmed = String(text ?? "").trim();
    const fence = String.fromCharCode(96).repeat(3);
    const match = new RegExp("^" + fence + "(?:json)?[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n" + fence + "$", "i").exec(trimmed);
    const json = (match?.[1] ?? trimmed).trim();
    try {
        return { json, value: JSON.parse(json) };
    } catch {
        return null;
    }
}

export function validateOutputJson(parsed, format) {
    const fail = (message) => httpError(502, message, "invalid_structured_output");
    if (!parsed) throw fail("Muse did not return valid JSON");
    if (format.type === "json_object" && (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)))
        throw fail("Muse did not return a JSON object");
    if (format.validate && !format.validate(parsed.value)) {
        const error = format.validate.errors?.[0];
        throw fail("Muse JSON output does not match the schema" +
            (error ? ": " + (error.instancePath || "/") + " " + error.message : ""));
    }
    return parsed.json;
}
