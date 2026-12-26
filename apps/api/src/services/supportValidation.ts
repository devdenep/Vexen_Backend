export function supportText(value: unknown, min: number, max: number): string | null {
    if (typeof value !== "string")
        return null;
    const text = value.trim();
    return text.length >= min && text.length <= max && !text.includes("\u0000") ? text : null;
}
export function validEntityId(value: unknown): value is string {
    return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}
