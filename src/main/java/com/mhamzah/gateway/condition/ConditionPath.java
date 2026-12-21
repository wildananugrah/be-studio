package com.mhamzah.gateway.condition;

import com.mhamzah.gateway.extension.ExecutionContext;
import com.mhamzah.gateway.mapping.JsonPath;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;

/**
 * The path of a {@code ${...}} placeholder: a {@link JsonPath} whose array positions may also be filters, e.g.
 * {@code request.body.parties[role='ADVISING_BANK'].country}. A filter reads as {@code [*]} limited to the items whose
 * field equals the value (text, number, true or false).
 */
final class ConditionPath {

    private static final String NAME = "[A-Za-z0-9_\\-]+";
    private static final Pattern FILTER = Pattern.compile("\\[\\s*(" + NAME + "(?:\\." + NAME + ")*)\\s*==?\\s*"
            + "('(?:[^']|'')*'|-?\\d+(?:\\.\\d+)?|true|false)\\s*]");
    private static final Pattern BAD_FILTER = Pattern.compile("\\[[^'\\]]*[=<>]");

    /** {@code field}: the filtered field with one {@code [*]} per array position up to its item. */
    private record Filter(JsonPath field, Object value) {

        boolean keeps(ExecutionContext ctx, int[] indices) {
            JsonNode actual = ctx.read(field.withIndices(indices));
            if (actual == null) {
                return false;
            }
            return switch (value) {
                case BigDecimal n -> actual.isNumber() && actual.decimalValue().compareTo(n) == 0;
                case Boolean b -> actual.isBoolean() && actual.booleanValue() == b;
                default -> actual.isString() && actual.stringValue().equals(value);
            };
        }
    }

    private final JsonPath path;
    private final List<Filter> filters;

    private ConditionPath(JsonPath path, List<Filter> filters) {
        this.path = path;
        this.filters = List.copyOf(filters);
    }

    static ConditionPath compile(String text) {
        List<Filter> filters = new ArrayList<>();
        StringBuilder plain = new StringBuilder();
        Matcher m = FILTER.matcher(text);
        int from = 0;
        while (m.find()) {
            plain.append(text, from, m.start()).append("[*]");
            filters.add(new Filter(JsonPath.compile(plain + "." + m.group(1)), literal(m.group(2))));
            from = m.end();
        }
        plain.append(text, from, text.length());
        if (BAD_FILTER.matcher(plain).find()) {
            throw new IllegalArgumentException("Invalid filter in path " + text
                    + "; use [field='text'], [field=12] or [field=true]");
        }
        return new ConditionPath(JsonPath.compile(plain.toString()), filters);
    }

    private static Object literal(String s) {
        if (s.startsWith("'")) {
            return s.substring(1, s.length() - 1).replace("''", "'");
        }
        return s.equals("true") || s.equals("false") ? (Object) Boolean.valueOf(s) : new BigDecimal(s);
    }

    /** The path with every filter as {@code [*]}. */
    JsonPath path() {
        return path;
    }

    boolean isArray() {
        return path.wildcardCount() > 0;
    }

    /** The values of an array path that pass its filters; an item without the field gives null. */
    List<JsonNode> readAll(ExecutionContext ctx) {
        List<JsonNode> out = new ArrayList<>();
        for (JsonPath.Match match : ctx.readAll(path)) {
            if (filters.stream().allMatch(f -> f.keeps(ctx, match.indices()))) {
                out.add(match.value());
            }
        }
        return out;
    }
}
