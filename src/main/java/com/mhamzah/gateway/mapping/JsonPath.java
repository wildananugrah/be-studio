package com.mhamzah.gateway.mapping;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/**
 * Small path syntax used for both reading and writing JSON (spec Section 6.2):
 * {@code $}, {@code .name}, {@code ['any name']}, {@code [n]}, {@code [*]}, and filters that pick array items by their
 * fields: {@code [role='X']}, {@code [role='X' && bank.country='SG']} (text in single or double quotes, number, true or false). A filter reads as
 * {@code [*]} limited to the items it keeps.
 * Reading a missing path yields {@code null}; writing creates intermediate nodes.
 */
public final class JsonPath {

    private static final Pattern SIMPLE_NAME = Pattern.compile("[A-Za-z0-9_\\-]+");

    private static final String NAME = "[A-Za-z0-9_\\-]+";
    private static final String TEST = "\\s*(" + NAME + "(?:\\." + NAME + ")*)\\s*==?\\s*"
            + "('(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|-?\\d+(?:\\.\\d+)?|true|false)\\s*";
    private static final Pattern FILTER_TEST = Pattern.compile(TEST);
    private static final Pattern FILTER = Pattern.compile("\\[" + TEST + "(?:(?:&&|\\band\\b)" + TEST + ")*]");
    private static final Pattern BAD_FILTER = Pattern.compile("\\s*" + NAME + "(?:\\." + NAME + ")*\\s*[=<>!].*");

    sealed interface Segment permits Field, Index, Wildcard, Filter {}

    record Field(String name) implements Segment {}

    record Index(int index) implements Segment {}

    record Wildcard() implements Segment {}

    /** The array items whose fields equal every value. */
    record Filter(List<Test> tests) implements Segment {

        boolean keeps(JsonNode item) {
            return tests.stream().allMatch(t -> t.holds(item));
        }
    }

    /** One {@code field = value} of a filter; {@code value} is a String, BigDecimal (no trailing zeros) or Boolean. */
    record Test(List<String> field, Object value) {

        boolean holds(JsonNode item) {
            JsonNode actual = item;
            for (String name : field) {
                actual = actual != null && actual.isObject() ? actual.get(name) : null;
            }
            if (actual == null) {
                return false;
            }
            return switch (value) {
                case BigDecimal n -> actual.isNumber() && actual.decimalValue().compareTo(n) == 0;
                case Boolean b -> actual.isBoolean() && actual.booleanValue() == b;
                default -> actual.isString() && actual.stringValue().equals(value);
            };
        }

        @Override
        public String toString() {
            String v = switch (value) {
                case BigDecimal n -> n.toPlainString();
                case Boolean b -> b.toString();
                default -> "'" + value.toString().replace("'", "''") + "'";
            };
            return String.join(".", field) + "=" + v;
        }
    }

    /**
     * One match of a wildcard read: the value (null if missing) and the position chosen for each {@code [*]}: the array
     * index, or for a filter the position among the items it keeps.
     */
    public record Match(int[] indices, JsonNode value) {}

    private final String text;
    private final List<Segment> segments;

    private JsonPath(String text, List<Segment> segments) {
        this.text = text;
        this.segments = List.copyOf(segments);
    }

    public static JsonPath compile(String path) {
        if (path == null || !path.startsWith("$")) {
            throw new IllegalArgumentException("Path must start with '$': " + path);
        }
        List<Segment> segments = new ArrayList<>();
        int i = 1;
        while (i < path.length()) {
            char c = path.charAt(i);
            if (c == '.') {
                int end = i + 1;
                while (end < path.length() && path.charAt(end) != '.' && path.charAt(end) != '[') {
                    end++;
                }
                String name = path.substring(i + 1, end);
                if (!SIMPLE_NAME.matcher(name).matches()) {
                    throw new IllegalArgumentException("Invalid field name '" + name + "' in path: " + path);
                }
                segments.add(new Field(name));
                i = end;
            } else if (c == '[') {
                Matcher filter = FILTER.matcher(path).region(i, path.length());
                if (filter.lookingAt()) {
                    segments.add(filter(filter.group()));
                    i = filter.end();
                    continue;
                }
                int close = path.indexOf(']', i);
                if (close < 0) {
                    throw new IllegalArgumentException("Unclosed '[' in path: " + path);
                }
                String inner = path.substring(i + 1, close);
                if (inner.equals("*")) {
                    segments.add(new Wildcard());
                } else if (inner.length() >= 2 && inner.startsWith("'") && inner.endsWith("'")) {
                    segments.add(new Field(inner.substring(1, inner.length() - 1)));
                } else if (inner.matches("\\d+")) {
                    segments.add(new Index(Integer.parseInt(inner)));
                } else if (BAD_FILTER.matcher(inner).matches()) {
                    throw new IllegalArgumentException("Invalid filter '[" + inner + "]' in path: " + path
                            + "; use [field='text'], [field=12] or [field=true], joined with &&");
                } else {
                    throw new IllegalArgumentException("Invalid bracket segment '[" + inner + "]' in path: " + path);
                }
                i = close + 1;
            } else {
                throw new IllegalArgumentException("Unexpected character '" + c + "' in path: " + path);
            }
        }
        return new JsonPath(path, segments);
    }

    private static Filter filter(String text) {
        List<Test> tests = new ArrayList<>();
        Matcher m = FILTER_TEST.matcher(text);
        int at = 1;
        while (m.find(at)) {
            String v = m.group(2);
            String quote = v.substring(0, 1);
            Object value = quote.equals("'") || quote.equals("\"")
                    ? v.substring(1, v.length() - 1).replace(quote + quote, quote)
                    : v.equals("true") || v.equals("false") ? (Object) Boolean.valueOf(v)
                    : new BigDecimal(v).stripTrailingZeros();
            tests.add(new Test(List.of(m.group(1).split("\\.")), value));
            at = m.end();
            if (text.startsWith("&&", at)) {
                at += 2;
            } else if (text.startsWith("and", at)) {
                at += 3;
            } else {
                break;
            }
        }
        return new Filter(List.copyOf(tests));
    }

    public boolean isRoot() {
        return segments.isEmpty();
    }

    /** Number of positions that may stand for several items: {@code [*]} and filters. */
    public int wildcardCount() {
        return (int) segments.stream().filter(JsonPath::many).count();
    }

    public boolean hasFilter() {
        return segments.stream().anyMatch(s -> s instanceof Filter);
    }

    /** True when the path picks items by filters only, so it can stand for one item: the first that matches. */
    public boolean filtersOnly() {
        return hasFilter() && segments.stream().noneMatch(s -> s instanceof Wildcard);
    }

    private static boolean many(Segment s) {
        return s instanceof Wildcard || s instanceof Filter;
    }

    /** First field name, e.g. {@code request} for {@code $.request.body.x}; null for the root path. */
    public String firstField() {
        return !segments.isEmpty() && segments.get(0) instanceof Field f ? f.name() : null;
    }

    /** Second field name, e.g. {@code inquiry} for {@code $.steps.inquiry.body}. */
    public String secondField() {
        return segments.size() > 1 && segments.get(1) instanceof Field f ? f.name() : null;
    }

    /** One entry per segment: the field name, or null for an array position ({@code [n]}, {@code [*]} or a filter). */
    public List<String> fieldNames() {
        List<String> names = new ArrayList<>();
        for (Segment s : segments) {
            names.add(s instanceof Field f ? f.name() : null);
        }
        return names;
    }

    /** The path up to (not including) the first {@code [*]} or filter; e.g. {@code $.a.items} for {@code $.a.items[*].x}. */
    public JsonPath prefixBeforeWildcard() {
        List<Segment> out = new ArrayList<>();
        StringBuilder sb = new StringBuilder("$");
        for (Segment s : segments) {
            if (many(s)) {
                break;
            }
            out.add(s);
            appendText(sb, s);
        }
        return new JsonPath(sb.toString(), out);
    }

    /** Replaces each {@code [*]} (or filter) in order with the given index. */
    public JsonPath withIndices(int[] indices) {
        List<Segment> out = new ArrayList<>(segments.size());
        StringBuilder sb = new StringBuilder("$");
        int w = 0;
        for (Segment s : segments) {
            Segment resolved = many(s) && w < indices.length ? new Index(indices[w++]) : s;
            out.add(resolved);
            appendText(sb, resolved);
        }
        return new JsonPath(sb.toString(), out);
    }

    /** Reads a path without wildcards. Returns null when any segment is missing. */
    public JsonNode read(JsonNode root) {
        if (wildcardCount() > 0) {
            throw new IllegalStateException("Use readAll for wildcard path " + text);
        }
        JsonNode current = root;
        for (Segment s : segments) {
            current = step(current, s);
            if (current == null) {
                return null;
            }
        }
        return current;
    }

    /** Reads a path with wildcards, returning one match per array element reached by the wildcards. */
    public List<Match> readAll(JsonNode root) {
        List<Match> out = new ArrayList<>();
        collect(root, 0, new int[0], out);
        return out;
    }

    private void collect(JsonNode current, int from, int[] indices, List<Match> out) {
        for (int i = from; i < segments.size(); i++) {
            Segment s = segments.get(i);
            if (many(s)) {
                if (current == null || !current.isArray()) {
                    return;
                }
                int position = 0;
                for (int e = 0; e < current.size(); e++) {
                    if (s instanceof Filter f && !f.keeps(current.get(e))) {
                        continue;
                    }
                    int[] next = java.util.Arrays.copyOf(indices, indices.length + 1);
                    next[indices.length] = position++;
                    collect(current.get(e), i + 1, next, out);
                }
                return;
            }
            current = step(current, s);
        }
        out.add(new Match(indices, current));
    }

    /**
     * The places in {@code root} this path stands for, with each {@code [*]} and filter replaced by the index of an
     * existing item; what follows the last of them may still be missing. Empty when no item matches.
     */
    public List<JsonPath> resolve(JsonNode root) {
        List<JsonPath> out = new ArrayList<>();
        resolve(root, 0, new int[0], out);
        return out;
    }

    private void resolve(JsonNode current, int from, int[] indices, List<JsonPath> out) {
        for (int i = from; i < segments.size(); i++) {
            Segment s = segments.get(i);
            if (many(s)) {
                if (current != null && current.isArray()) {
                    for (int e = 0; e < current.size(); e++) {
                        if (!(s instanceof Filter f) || f.keeps(current.get(e))) {
                            int[] next = java.util.Arrays.copyOf(indices, indices.length + 1);
                            next[indices.length] = e;
                            resolve(current.get(e), i + 1, next, out);
                        }
                    }
                }
                return;
            }
            current = step(current, s);
        }
        out.add(withIndices(indices));
    }

    private static JsonNode step(JsonNode current, Segment s) {
        if (current == null) {
            return null;
        }
        JsonNode next = switch (s) {
            case Field f -> current.isObject() ? current.get(f.name()) : null;
            case Index ix -> current.isArray() ? current.get(ix.index()) : null;
            case Wildcard _, Filter _ -> throw new IllegalStateException("wildcard");
        };
        return next == null || next.isMissingNode() ? null : next;
    }

    /**
     * Writes {@code value} at this path, creating intermediate objects and arrays, and returns the root (which may be
     * a new node). Writing an object to {@code $} merges its fields into an object root; any other value (an array,
     * e.g. a list response) replaces an empty root. A path starting with {@code [n]} makes the root an array.
     */
    public JsonNode write(JsonNode root, JsonNode value) {
        if (wildcardCount() > 0) {
            throw new IllegalStateException("Cannot write to wildcard path " + text + "; resolve indices first");
        }
        if (segments.isEmpty()) {
            if (value instanceof ObjectNode obj && root instanceof ObjectNode r) {
                r.setAll(obj);
                return r;
            }
            if (root != null && !root.isEmpty() && !(root.isArray() && value.isArray())) {
                throw new IllegalArgumentException("Cannot write " + kind(value) + " to '$': the body already has "
                        + kind(root) + " content");
            }
            return value;
        }
        boolean rootArray = !(segments.get(0) instanceof Field);
        if (root == null || (rootArray ? !root.isArray() : !root.isObject())) {
            if (root != null && !root.isEmpty()) {
                throw new IllegalArgumentException("Cannot write " + text + ": the body is " + kind(root)
                        + ", not " + (rootArray ? "an array" : "an object"));
            }
            root = rootArray ? JsonNodeFactory.instance.arrayNode() : JsonNodeFactory.instance.objectNode();
        }
        JsonNode current = root;
        for (int i = 0; i < segments.size() - 1; i++) {
            current = child(current, segments.get(i), segments.get(i + 1));
        }
        Segment last = segments.getLast();
        switch (last) {
            case Field f -> asObject(current, f.name()).set(f.name(), value);
            case Index ix -> {
                if (!(current instanceof ArrayNode arr)) {
                    throw new IllegalArgumentException("Expected array at index segment [" + ix.index() + "]");
                }
                pad(arr, ix.index(), null);
                arr.set(ix.index(), value);
            }
            case Wildcard _, Filter _ -> throw new IllegalStateException("wildcard");
        }
        return root;
    }

    private static String kind(JsonNode n) {
        return n.isArray() ? "an array" : n.isObject() ? "an object" : "a single value";
    }

    /** Returns the container at {@code s} under {@code current}, creating it with the type {@code next} needs. */
    private static JsonNode child(JsonNode current, Segment s, Segment next) {
        boolean wantArray = next instanceof Index;
        JsonNodeFactory f = JsonNodeFactory.instance;
        switch (s) {
            case Field field -> {
                ObjectNode obj = asObject(current, field.name());
                JsonNode existing = obj.get(field.name());
                if (existing == null || !(wantArray ? existing.isArray() : existing.isObject())) {
                    existing = wantArray ? f.arrayNode() : f.objectNode();
                    obj.set(field.name(), existing);
                }
                return existing;
            }
            case Index ix -> {
                if (!(current instanceof ArrayNode arr)) {
                    throw new IllegalArgumentException("Expected array at index segment [" + ix.index() + "]");
                }
                pad(arr, ix.index(), wantArray ? null : s);
                JsonNode existing = arr.get(ix.index());
                if (existing == null || !(wantArray ? existing.isArray() : existing.isObject())) {
                    existing = wantArray ? f.arrayNode() : f.objectNode();
                    arr.set(ix.index(), existing);
                }
                return existing;
            }
            case Wildcard _, Filter _ -> throw new IllegalStateException("wildcard");
        }
    }

    private static ObjectNode asObject(JsonNode node, String field) {
        if (!(node instanceof ObjectNode obj)) {
            throw new IllegalArgumentException("Expected object when writing field '" + field + "'");
        }
        return obj;
    }

    /** Ensures {@code arr} has an element at {@code index}; padding with empty objects (or nulls when {@code objectPad} is null). */
    private static void pad(ArrayNode arr, int index, Segment objectPad) {
        while (arr.size() <= index) {
            if (objectPad != null) {
                arr.add(JsonNodeFactory.instance.objectNode());
            } else {
                arr.addNull();
            }
        }
    }

    private static void appendText(StringBuilder sb, Segment s) {
        switch (s) {
            case Field f -> {
                if (SIMPLE_NAME.matcher(f.name()).matches()) {
                    sb.append('.').append(f.name());
                } else {
                    sb.append("['").append(f.name()).append("']");
                }
            }
            case Index ix -> sb.append('[').append(ix.index()).append(']');
            case Wildcard w -> sb.append("[*]");
            case Filter f -> sb.append('[')
                    .append(String.join(" && ", f.tests().stream().map(Test::toString).toList())).append(']');
        }
    }

    /** Number of segments; 0 for {@code $}. */
    public int size() {
        return segments.size();
    }

    /** True when {@code prefix} is this path or a parent of it, segment by segment ({@code [*]} only matches {@code [*]}, a filter the same filter). */
    public boolean startsWith(JsonPath prefix) {
        return prefix.segments.size() <= segments.size()
                && segments.subList(0, prefix.segments.size()).equals(prefix.segments);
    }

    /** The path from segment {@code from} on, as a path of its own: {@code $.a.b.c}.tail(1) is {@code $.b.c}. */
    public JsonPath tail(int from) {
        List<Segment> out = segments.subList(Math.min(from, segments.size()), segments.size());
        StringBuilder sb = new StringBuilder("$");
        out.forEach(s -> appendText(sb, s));
        return new JsonPath(sb.toString(), out);
    }

    /** Removes what this path points to from {@code root} (every element for a {@code [*]}, the matching ones for a filter); missing parts are ignored. */
    public void remove(JsonNode root) {
        if (!segments.isEmpty()) {
            remove(root, 0);
        }
    }

    private void remove(JsonNode current, int i) {
        if (current == null) {
            return;
        }
        Segment s = segments.get(i);
        boolean last = i == segments.size() - 1;
        switch (s) {
            case Wildcard w -> {
                if (current instanceof ArrayNode arr) {
                    if (last) {
                        arr.removeAll();
                    } else {
                        arr.forEach(e -> remove(e, i + 1));
                    }
                }
            }
            case Filter f -> {
                if (current instanceof ArrayNode arr) {
                    for (int e = arr.size() - 1; e >= 0; e--) {
                        if (f.keeps(arr.get(e))) {
                            if (last) {
                                arr.remove(e);
                            } else {
                                remove(arr.get(e), i + 1);
                            }
                        }
                    }
                }
            }
            case Field f -> {
                if (current instanceof ObjectNode obj) {
                    if (last) {
                        obj.remove(f.name());
                    } else {
                        remove(obj.get(f.name()), i + 1);
                    }
                }
            }
            case Index ix -> {
                if (current instanceof ArrayNode arr && ix.index() < arr.size()) {
                    if (last) {
                        arr.remove(ix.index());
                    } else {
                        remove(arr.get(ix.index()), i + 1);
                    }
                }
            }
        }
    }

    /** Equal when the segments are: {@code $.a['b']} equals {@code $.a.b}. */
    @Override
    public boolean equals(Object o) {
        return o instanceof JsonPath p && p.segments.equals(segments);
    }

    @Override
    public int hashCode() {
        return segments.hashCode();
    }

    @Override
    public String toString() {
        return text;
    }
}
