import { httpError } from "./http.mjs";

import { schemaValidator } from "./schema-validator.mjs";

function invalidChoice(message) {
    return httpError(400, message, "invalid_tool_choice");
}

export function prepareToolPolicy(body, available = body.tools) {
    const choice = body.tool_choice ?? "auto";
    if (body.parallel_tool_calls != null && typeof body.parallel_tool_calls !== "boolean")
        throw httpError(400, "parallel_tool_calls must be a boolean", "invalid_parallel_tool_calls");
    const parallel = body.parallel_tool_calls !== false;
    if (choice === "none")
        return {
            tools: null,
            instruction: "Tool choice for this turn: do not call any client tool.",
            required: false,
            parallel,
            validators: new Map(),
        };

    let name = null;
    if (choice !== "auto" && choice !== "required") {
        if (choice?.type !== "function")
            throw invalidChoice("tool_choice must be auto, none, required, or a named function");
        name = choice.function?.name ?? choice.name;
        if (typeof name !== "string" || !name.trim())
            throw invalidChoice("A named tool_choice must include a function name");
    }

    if (available != null && !Array.isArray(available))
        throw httpError(400, "tools must be an array", "invalid_tools");
    const definitions = new Map();
    for (const tool of available ?? []) {
        const definition = tool?.function ?? tool;
        if (typeof definition?.name !== "string" || !definition.name.trim())
            throw httpError(400, "Every tool must have a function name", "invalid_tools");
        if (definitions.has(definition.name))
            throw httpError(400, "Duplicate tool name: " + definition.name, "invalid_tools");
        definitions.set(definition.name, tool);
    }
    if (name !== null && !definitions.has(name))
        throw invalidChoice("tool_choice names an unavailable function: " + name);
    if (choice === "required" && definitions.size === 0)
        throw invalidChoice("tool_choice required needs at least one available function");

    const tools = name === null ? [...definitions.values()] : [definitions.get(name)];
    const checks = new Map();
    for (const tool of tools) {
        const definition = tool.function ?? tool;
        if (definition.parameters === undefined || definition.parameters === null) continue;
        try {
            checks.set(definition.name, schemaValidator(definition.parameters));
        } catch {
            throw httpError(400, "Invalid or unsupported parameter schema for " + definition.name, "invalid_tool_schema");
        }
    }
    const required = name !== null || choice === "required";
    const instruction = name !== null
        ? "Tool choice for this turn: call " + JSON.stringify(name) + " before giving a final answer. Call only that client tool."
        : choice === "required"
          ? "Tool choice for this turn: call at least one listed client tool before giving a final answer."
          : tools.length
            ? "Tool choice for this turn: call a listed client tool only if needed. A direct answer is allowed."
            : "";
    const batchRule = !tools.length ? "" : parallel ? " Multiple client calls are allowed if needed." : " Call at most one client tool in this turn.";
    return { tools: tools.length ? tools : null, required, parallel, instruction: instruction + batchRule, validators: checks };
}

export function validateToolCalls(policy, calls) {
    if (!policy.parallel && calls.length > 1)
        throw httpError(502, "Muse returned multiple calls with parallel_tool_calls disabled", "parallel_tool_calls_disabled");
    if (policy.required && calls.length === 0)
        throw httpError(502, "Muse did not return the required tool call", "tool_call_required");
    for (const call of calls) {
        const args = JSON.parse(call.arguments);
        if (!args || typeof args !== "object" || Array.isArray(args))
            throw httpError(502, "Arguments for " + call.name + " must be a JSON object", "invalid_tool_arguments");
        const validate = policy.validators.get(call.name);
        if (!validate || validate(args)) continue;
        const problem = validate.errors?.[0];
        const detail = problem ? (problem.instancePath || "/") + " " + problem.message : "schema mismatch";
        throw httpError(502, "Invalid arguments for " + call.name + ": " + detail, "invalid_tool_arguments");
    }
}
