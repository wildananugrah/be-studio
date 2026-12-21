package com.mhamzah.gateway.condition;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.mhamzah.gateway.extension.ErrorType;
import com.mhamzah.gateway.extension.ExecutionContext;
import com.mhamzah.gateway.extension.GatewayError;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class ConditionTest {

    private final JsonMapper mapper = JsonMapper.builder().build();
    private ExecutionContext ctx;

    @BeforeEach
    void setUp() {
        ObjectNode request = (ObjectNode) mapper.readTree("""
                {"headers":{"x-id":"abc"},"body":{"amount":150.5,"count":3,"vip":true}}""");
        ctx = new ExecutionContext("F", "c", Map.of(), request);
        ctx.putStepResult("inquiry", (ObjectNode) mapper.readTree("""
                {"outcome":"SUCCESS","status":200,"body":{"status":"ACTIVE","responseCode":"00"}}"""));
    }

    private boolean eval(String expr) {
        return Condition.compile(expr).evaluate(ctx);
    }

    @Test
    void comparesStringsFromContext() {
        assertThat(eval("${steps.inquiry.body.status} == 'ACTIVE'")).isTrue();
        assertThat(eval("${steps.inquiry.body.responseCode} != '00'")).isFalse();
    }

    @Test
    void comparesNumbersAcrossTypes() {
        assertThat(eval("${request.body.amount} > 100")).isTrue();
        assertThat(eval("${request.body.count} == 3")).isTrue();
        assertThat(eval("${request.body.amount} <= 150.5")).isTrue();
    }

    @Test
    void booleanLogicAndBracketPaths() {
        assertThat(eval("${request.body.vip} and ${request.headers['x-id']} == 'abc'")).isTrue();
        assertThat(eval("not ${request.body.vip} or ${steps.inquiry.status} == 200")).isTrue();
    }

    @Test
    void symbolicAndOrNotWithParentheses() {
        assertThat(eval("${request.body.amount} > 100 && ${steps.inquiry.body.status} == 'ACTIVE'")).isTrue();
        assertThat(eval("${request.body.amount} > 1000000 || ${request.body.count} == 3")).isTrue();
        assertThat(eval("!(${request.body.amount} > 100) && ${request.body.count} == 3")).isFalse();
        assertThat(eval("(${request.body.amount} > 1000000 || ${request.body.count} == 3) && ${request.body.vip}")).isTrue();
    }

    @Test
    void whatTheStudioBuilderWrites() {
        // rows joined by && / ||, "is empty", "matches", a field compared with another, quoted text
        assertThat(eval("${request.body.amount} > 100 && ${steps.inquiry.body.status} == 'ACTIVE'"
                + " && (${request.body.note} == null || ${request.body.note} == '')")).isTrue();
        assertThat(eval("(${request.headers['x-id']} != null && ${request.headers['x-id']} != '')"
                + " || ${steps.inquiry.body.responseCode} matches '^[0-9]{2}$'")).isTrue();
        assertThat(eval("${steps.inquiry.body.responseCode} matches '^[A-Z]+$'")).isFalse();
        assertThat(eval("${request.body.count} == ${request.body.count} && 'it''s' == 'it''s'")).isTrue();
    }

    @Test
    void missingValuesAreNull() {
        assertThat(eval("${request.body.nope} == null")).isTrue();
        assertThat(eval("${steps.notRunYet.outcome} == 'SKIPPED'")).isFalse();
    }

    @Test
    void exposesReferencedPaths() {
        var c = Condition.compile("${steps.a.body.x} == 1 and ${request.body.y} == 2");
        assertThat(c.references()).extracting(Object::toString)
                .containsExactly("$.steps.a.body.x", "$.request.body.y");
    }

    @Test
    void nonBooleanResultIsMappingError() {
        assertThatThrownBy(() -> eval("${request.body.count} + 1"))
                .isInstanceOfSatisfying(GatewayError.class, e -> assertThat(e.type()).isEqualTo(ErrorType.MAPPING_ERROR));
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "T(java.lang.Runtime).getRuntime() != null",
        "new java.io.File('x') != null",
        "@someBean != null",
        "'abc'.length() == 3",
        "${request.body.count}.class != null",
        "#root != null",
        "#p5 == 1",
        "{1,2}.size() == 2",
        "${request.body.count} = 5",
    })
    void sandboxRejectsUnsafeConstructsAtCompile(String expr) {
        assertThatThrownBy(() -> Condition.compile(expr)).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void rejectsSyntaxErrorsAndBadPaths() {
        assertThatThrownBy(() -> Condition.compile("${request.body.x} ==")).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> Condition.compile("${request..x} == 1")).isInstanceOf(IllegalArgumentException.class);
    }

    // ---------- arrays: [*] and [field='value'] ----------

    private boolean evalBody(String body, String expr) {
        ObjectNode request = (ObjectNode) mapper.readTree("{\"body\":" + body + "}");
        return Condition.compile(expr).evaluate(new ExecutionContext("F", "c", Map.of(), request));
    }

    private static final String PARTIES = """
            {"parties":[
              {"role":"APPLICANT","country":"ID","share":10,"bank":{"code":"A"}},
              {"role":"BENEFICIARY","country":"SG","share":20},
              {"role":"ADVISING_BANK","country":"SG","share":30,"main":true,"bank":{"code":"it's"}}]}""";

    @ParameterizedTest
    @CsvSource(delimiter = ';', quoteCharacter = '"', value = {
        // any item
        "${request.body.parties[*].role} == 'ADVISING_BANK'; true",
        "'ADVISING_BANK' == ${request.body.parties[*].role}; true",
        "${request.body.parties[*].role} == 'ISSUING_BANK'; false",
        "${request.body.parties[*].share} > 25; true",
        "${request.body.parties[*].share} > 30; false",
        "${request.body.parties[*].role} matches '.*_BANK'; true",
        "${request.body.parties[*].bank.code} matches 'Z'; false",
        // != is the opposite of ==: no item equals
        "${request.body.parties[*].role} != 'ADVISING_BANK'; false",
        "${request.body.parties[*].role} != 'ISSUING_BANK'; true",
        // joined with and / or / not and plain fields
        "${request.body.parties[*].role} == 'X' || ${request.body.parties[*].country} == 'ID'; true",
        "!(${request.body.parties[*].role} == 'X') && ${request.body.nope} == null; true",
        "${request.body.parties[*].role} == 'ADVISING_BANK' && ${request.body.parties[*].country} == 'ID'; true",
        // a filter keeps the other fields on the same item
        "${request.body.parties[role='ADVISING_BANK'].country} == 'ID'; false",
        "${request.body.parties[role='ADVISING_BANK'].country} == 'SG'; true",
        "${request.body.parties[ role == 'ADVISING_BANK' ].country} == 'SG'; true",
        "${request.body.parties[share=20].role} == 'BENEFICIARY'; true",
        "${request.body.parties[role='ADVISING_BANK' && country='SG'].share} == 30; true",
        "${request.body.parties[role='ADVISING_BANK' && country='ID']} != null; false",
        "${request.body.parties[share=20.0].role} == 'BENEFICIARY'; true",
        "${request.body.parties[main=true].role} == 'ADVISING_BANK'; true",
        "${request.body.parties[bank.code='it''s'].role} == 'ADVISING_BANK'; true",
        "${request.body.parties[role='ADVISING_BANK']} != null; true",
        "${request.body.parties[role='ISSUING_BANK']} == null; true",
        "${request.body.parties[role='ISSUING_BANK'].country} == 'ID'; false",
    })
    void readsArrays(String expr, boolean expected) {
        assertThat(evalBody(PARTIES, expr)).isEqualTo(expected);
    }

    @ParameterizedTest
    @ValueSource(strings = {"{}", "{\"parties\":[]}", "{\"parties\":null}", "{\"parties\":\"x\"}"})
    void noItemsCountAsNull(String body) {
        assertThat(evalBody(body, "${request.body.parties[*].role} == 'ADVISING_BANK'")).isFalse();
        assertThat(evalBody(body, "${request.body.parties[*].role} != 'ADVISING_BANK'")).isTrue();
        assertThat(evalBody(body, "${request.body.parties[*].role} == null")).isTrue();
        assertThat(evalBody(body, "${request.body.parties[*].share} < 5")).isFalse();
        assertThat(evalBody(body, "${request.body.parties[*].role} matches '.*'")).isFalse();
    }

    @Test
    void aFilterMayUseDoubleQuotes() {
        assertThat(evalBody(PARTIES, "${request.body.parties[role=\"ADVISING_BANK\"].country} == 'SG'")).isTrue();
    }

    @Test
    void nestedArraysAndFilters() {
        String body = """
                {"groups":[{"id":1,"parties":[{"role":"A","ok":"N"}]},{"id":2,"parties":[{"role":"A","ok":"Y"}]}]}""";
        assertThat(evalBody(body, "${request.body.groups[*].parties[role='A'].ok} == 'Y'")).isTrue();
        assertThat(evalBody(body, "${request.body.groups[id=1].parties[role='A'].ok} == 'Y'")).isFalse();
        assertThat(evalBody(body, "${request.body.groups[id=2].parties[*].ok} == 'Y'")).isTrue();
    }

    @Test
    void arrayPathsAreReferenced() {
        assertThat(Condition.compile("${steps.a.body.parties[role='X'].country} == 'ID'").references())
                .extracting(Object::toString).containsExactly("$.steps.a.body.parties[role='X'].country");
    }

    @Test
    void anIncomparableItemIsMappingError() {
        assertThatThrownBy(() -> evalBody(PARTIES, "${request.body.parties[*].role} > 5"))
                .isInstanceOfSatisfying(GatewayError.class, e -> assertThat(e.type()).isEqualTo(ErrorType.MAPPING_ERROR));
    }

    @ParameterizedTest
    @ValueSource(strings = {
        "${request.body.items[*].amount} + 1 > 5",
        "${request.body.items[*].vip}",
        "!${request.body.items[*].vip}",
        "${request.body.items[*].vip} == true ? true : false",
        "${request.body.a[*].x} == ${request.body.b[*].x}",
        "${request.body.items[role=ADVISING].x} == 1",
        "${request.body.items[role!='A'].x} == 1",
    })
    void rejectsUnsupportedArrayUseAtCompile(String expr) {
        assertThatThrownBy(() -> Condition.compile(expr)).isInstanceOf(IllegalArgumentException.class);
    }
}
