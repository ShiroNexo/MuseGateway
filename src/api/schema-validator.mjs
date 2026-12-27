import Ajv from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";

const options = {
    strict: false,
    ownProperties: true,
    validateFormats: false,
    addUsedSchema: false,
};
const draft7 = new Ajv(options);
const draft2019 = new Ajv2019(options);
const draft2020 = new Ajv2020(options);
const validators = new Map();
const MAX_VALIDATORS = 256;

export function schemaValidator(schema) {
    const key = JSON.stringify(schema);
    const existing = validators.get(key);
    if (existing) return existing;
    const dialect = String(schema?.$schema ?? "");
    const ajv = dialect.includes("2020-12")
        ? draft2020
        : dialect.includes("2019-09")
          ? draft2019
          : draft7;
    try {
        const validate = ajv.compile(schema);
        if (validators.size >= MAX_VALIDATORS)
            validators.delete(validators.keys().next().value);
        validators.set(key, validate);
        return validate;
    } finally {
        if (typeof schema === "object" && schema !== null) ajv.removeSchema(schema);
    }
}
