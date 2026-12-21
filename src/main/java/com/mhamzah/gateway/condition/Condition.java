package com.mhamzah.gateway.condition;

import com.mhamzah.gateway.extension.ErrorType;
import com.mhamzah.gateway.extension.ExecutionContext;
import com.mhamzah.gateway.extension.GatewayError;
import com.mhamzah.gateway.mapping.JsonPath;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.expression.EvaluationException;
import org.springframework.expression.ParseException;
import org.springframework.expression.spel.ExpressionState;
import org.springframework.expression.spel.SpelNode;
import org.springframework.expression.spel.standard.SpelExpression;
import org.springframework.expression.spel.standard.SpelExpressionParser;
import org.springframework.expression.spel.support.SimpleEvaluationContext;
import tools.jackson.databind.JsonNode;

/**
 * A step condition or success expression (spec Section 6.5): restricted SpEL where {@code ${path}}
 * placeholders refer to context paths, e.g. {@code ${steps.inquiry.body.status} == 'ACTIVE'}.
 *
 * <p>Only literals, comparisons, boolean logic, arithmetic, ternary/elvis and {@code matches} are allowed.
 * Type references, constructors, bean references, method calls, property access and assignment are
 * rejected at compile time; evaluation additionally runs in a read-only {@link SimpleEvaluationContext}.
 *
 * <p>An array path ({@code [*]}, or {@code [field='value']} to keep some items) must be one side of a comparison joined
 * with and / or / not. The comparison is true when any item satisfies it; {@code !=} is the opposite of {@code ==}, so
 * true when no item equals. No items count as one null.
 */
public final class Condition {

    private static final Pattern PLACEHOLDER = Pattern.compile("\\$\\{([^}]*)}");
    private static final Pattern VARIABLE = Pattern.compile("#p(\\d+)");
    private static final SpelExpressionParser PARSER = new SpelExpressionParser();
    private static final Set<String> ALLOWED_NODES = Set.of(
            "OpEQ", "OpNE", "OpLT", "OpGT", "OpLE", "OpGE",
            "OpAnd", "OpOr", "OperatorNot",
            "OpPlus", "OpMinus", "OpMultiply", "OpDivide", "OpModulus",
            "Ternary", "Elvis", "OperatorMatches", "OperatorBetween",
            "StringLiteral", "IntLiteral", "LongLiteral", "RealLiteral", "FloatLiteral",
            "BooleanLiteral", "NullLiteral", "VariableReference");

    private static final Set<String> LOGIC_NODES = Set.of("OpAnd", "OpOr", "OperatorNot");
    private static final Set<String> COMPARISON_NODES = Set.of(
            "OpEQ", "OpNE", "OpLT", "OpGT", "OpLE", "OpGE", "OperatorMatches");

    private final String text;
    private final SpelExpression expression;
    private final List<JsonPath> references;
    private final boolean readsArrays;

    private Condition(String text, SpelExpression expression, List<JsonPath> references) {
        this.text = text;
        this.expression = expression;
        this.references = List.copyOf(references);
        this.readsArrays = references.stream().anyMatch(Condition::isArray);
    }

    public static Condition compile(String text) {
        if (text == null || text.isBlank()) {
            throw new IllegalArgumentException("Condition is empty");
        }
        List<JsonPath> refs = new ArrayList<>();
        Matcher m = PLACEHOLDER.matcher(text);
        StringBuilder spel = new StringBuilder();
        while (m.find()) {
            refs.add(JsonPath.compile("$." + m.group(1).trim()));
            m.appendReplacement(spel, "#p" + (refs.size() - 1));
        }
        m.appendTail(spel);
        SpelExpression expr;
        try {
            expr = (SpelExpression) PARSER.parseExpression(spel.toString());
        } catch (ParseException e) {
            throw new IllegalArgumentException("Invalid expression '" + text + "': " + e.getSimpleMessage(), e);
        }
        checkAllowed(expr.getAST(), refs.size(), text);
        checkArrayUse(expr.getAST(), refs, text);
        return new Condition(text, expr, refs);
    }

    private static void checkAllowed(SpelNode node, int variableCount, String text) {
        String kind = node.getClass().getSimpleName();
        if (!ALLOWED_NODES.contains(kind)) {
            throw new IllegalArgumentException("Construct '" + node.toStringAST() + "' (" + kind
                    + ") is not allowed in expression '" + text + "'");
        }
        if (kind.equals("VariableReference")) {
            Matcher v = VARIABLE.matcher(node.toStringAST());
            if (!v.matches() || Integer.parseInt(v.group(1)) >= variableCount) {
                throw new IllegalArgumentException("Variable '" + node.toStringAST()
                        + "' is not allowed; use ${path} placeholders in expression '" + text + "'");
            }
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            checkAllowed(node.getChild(i), variableCount, text);
        }
    }

    /** Array paths may only be one side of a comparison, under nothing but and / or / not. */
    private static void checkArrayUse(SpelNode node, List<JsonPath> refs, String text) {
        if (!containsArray(node, refs)) {
            return;
        }
        String kind = node.getClass().getSimpleName();
        if (LOGIC_NODES.contains(kind)) {
            for (int i = 0; i < node.getChildCount(); i++) {
                checkArrayUse(node.getChild(i), refs, text);
            }
            return;
        }
        if (COMPARISON_NODES.contains(kind)) {
            boolean left = arrayVariable(node.getChild(0), refs) >= 0;
            boolean right = arrayVariable(node.getChild(1), refs) >= 0;
            if (left && !containsArray(node.getChild(1), refs) || right && !containsArray(node.getChild(0), refs)) {
                return;
            }
        }
        throw new IllegalArgumentException("An array path ([*] or [field='value']) must be compared directly with one "
                + "value, e.g. ${request.body.items[*].type} == 'A', in expression '" + text + "'");
    }

    private static boolean isArray(JsonPath path) {
        return path.wildcardCount() > 0;
    }

    private static boolean containsArray(SpelNode node, List<JsonPath> refs) {
        if (arrayVariable(node, refs) >= 0) {
            return true;
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            if (containsArray(node.getChild(i), refs)) {
                return true;
            }
        }
        return false;
    }

    /** The index of the array path that {@code node} stands for, or -1. */
    private static int arrayVariable(SpelNode node, List<JsonPath> refs) {
        Matcher v = VARIABLE.matcher(node.toStringAST());
        if (!v.matches()) {
            return -1;
        }
        int i = Integer.parseInt(v.group(1));
        return isArray(refs.get(i)) ? i : -1;
    }

    /** Context paths referenced by placeholders, in order of appearance. */
    public List<JsonPath> references() {
        return references;
    }

    public boolean evaluate(ExecutionContext ctx) {
        SimpleEvaluationContext ec = SimpleEvaluationContext.forReadOnlyDataBinding().build();
        for (int i = 0; i < references.size(); i++) {
            if (!isArray(references.get(i))) {
                ec.setVariable("p" + i, toJava(ctx.read(references.get(i))));
            }
        }
        Object result;
        try {
            result = readsArrays
                    ? evaluate(expression.getAST(), new ExpressionState(ec), ctx)
                    : expression.getValue(ec);
        } catch (EvaluationException e) {
            throw failure("Expression '" + text + "' failed: " + e.getMessage(), e);
        }
        if (!(result instanceof Boolean b)) {
            throw failure("Expression '" + text + "' did not return a boolean", null);
        }
        return b;
    }

    /** Evaluates and / or / not here, so that each comparison with an array path is tried per item. */
    private boolean evaluate(SpelNode node, ExpressionState state, ExecutionContext ctx) {
        if (containsArray(node, references)) {
            return switch (node.getClass().getSimpleName()) {
                case "OpAnd" -> evaluate(node.getChild(0), state, ctx) && evaluate(node.getChild(1), state, ctx);
                case "OpOr" -> evaluate(node.getChild(0), state, ctx) || evaluate(node.getChild(1), state, ctx);
                case "OperatorNot" -> !evaluate(node.getChild(0), state, ctx);
                default -> compareItems(node, state, ctx);
            };
        }
        return bool(node, state);
    }

    private boolean compareItems(SpelNode node, ExpressionState state, ExecutionContext ctx) {
        int left = arrayVariable(node.getChild(0), references);
        int variable = left >= 0 ? left : arrayVariable(node.getChild(1), references);
        List<JsonNode> items = ctx.readAll(references.get(variable)).stream().map(JsonPath.Match::value).toList();
        if (items.isEmpty()) {
            items = Collections.singletonList(null);
        }
        String kind = node.getClass().getSimpleName();
        boolean notEqual = kind.equals("OpNE");
        boolean equality = notEqual || kind.equals("OpEQ");
        for (JsonNode item : items) {
            Object value = toJava(item);
            if (value == null && !equality) {
                continue; // a missing value is not greater, less or a match
            }
            state.getEvaluationContext().setVariable("p" + variable, value);
            if (bool(node, state) != notEqual) {
                return !notEqual;
            }
        }
        return notEqual;
    }

    private boolean bool(SpelNode node, ExpressionState state) {
        if (node.getValue(state) instanceof Boolean b) {
            return b;
        }
        throw failure("A part of expression '" + text + "' joined with and / or / not is not a boolean", null);
    }

    private static GatewayError failure(String message, Throwable cause) {
        return GatewayError.of(ErrorType.MAPPING_ERROR).message(message).details(List.of(message)).cause(cause).build();
    }

    private static Object toJava(JsonNode node) {
        if (node == null || node.isNull() || node.isMissingNode()) {
            return null;
        }
        if (node.isBoolean()) {
            return node.booleanValue();
        }
        if (node.isIntegralNumber() && node.canConvertToLong()) {
            return node.longValue();
        }
        if (node.isNumber()) {
            return node.decimalValue();
        }
        if (node.isString()) {
            return node.stringValue();
        }
        return node.toString();
    }

    @Override
    public String toString() {
        return text;
    }
}
