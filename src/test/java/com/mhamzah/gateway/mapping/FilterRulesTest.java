package com.mhamzah.gateway.mapping;

import static com.mhamzah.gateway.mapping.RuleBuilder.body;
import static com.mhamzah.gateway.mapping.RuleBuilder.to;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.mhamzah.gateway.extension.ErrorType;
import com.mhamzah.gateway.extension.ExecutionContext;
import com.mhamzah.gateway.extension.GatewayError;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** Rules whose paths pick array items by their fields: {@code $.parties[role='X' && country='SG'].swift}. */
class FilterRulesTest {

    private static final String REQUEST = """
            {"body":{"code":"NEW","parties":[
              {"role":"APPLICANT","country":"SG","swift":"S0"},
              {"role":"ADVISING_BANK","country":"ID","swift":"S1"},
              {"role":"ADVISING_BANK","country":"SG"}]}}""";

    private final JsonMapper mapper = JsonMapper.builder().build();
    private final MappingEngine engine = new MappingEngine();
    private ExecutionContext ctx;

    @BeforeEach
    void setUp() {
        ctx = new ExecutionContext("F1", "corr-1", Map.of(), (ObjectNode) mapper.readTree(REQUEST));
    }

    private MappedMessage map(CompiledRule... rules) {
        return engine.apply(CopyRules.prepare(List.of(rules)), ctx);
    }

    private static CompiledRule list() {
        return body("$.parties").from("$.request.body.parties").build();
    }

    private static CompiledRule remove(String target) {
        return new CompiledRule(2L, 0, TargetType.REMOVE, JsonPath.compile(target), null, null, null, null, null, null,
                null, null, false);
    }

    private static List<String> swifts(JsonNode body) {
        return body.get("parties").valueStream().map(p -> p.path("swift").asString("-")).toList();
    }

    @Test
    void writesOnlyTheItemThatMatchesEveryField() {
        var out = map(list(), body("$.parties[role='ADVISING_BANK' && country='SG'].swift").from("$.request.body.code").build());
        assertThat(swifts(out.body())).containsExactly("S0", "S1", "NEW");
    }

    @Test
    void writesEveryMatchingItemAndNestedFields() {
        var out = map(list(), body("$.parties[role='ADVISING_BANK'].bank.code").constant("X").build());
        assertThat(out.body().get("parties").valueStream().map(p -> p.path("bank").path("code").asString("-")))
                .containsExactly("-", "X", "X");
    }

    @Test
    void theRequestIsNotChanged() {
        map(list(), body("$.parties[role='APPLICANT'].swift").constant("X").build(),
                body("$.again").from("$.request.body.parties").build(),
                body("$.again[role='APPLICANT'].swift").constant("Y").build());
        assertThat(ctx.read("$.request")).isEqualTo(mapper.readTree(REQUEST));
    }

    @Test
    void anObjectWrittenToSeveralItemsIsNotShared() {
        var out = map(list(), body("$.parties[role='ADVISING_BANK'].bank").constant("{\"code\":\"A\"}").build(),
                body("$.parties[country='SG' && role='ADVISING_BANK'].bank.code").constant("B").build());
        assertThat(out.body().at("/parties/1/bank/code").asString()).isEqualTo("A");
        assertThat(out.body().at("/parties/2/bank/code").asString()).isEqualTo("B");
    }

    @Test
    void noMatchWritesNothing() {
        assertThat(map(list(), body("$.parties[role='NONE'].swift").constant("X").build()).body())
                .isEqualTo(map(list()).body());
        // the list was never written: nothing to match, and nothing is created
        assertThat(map(body("$.parties[role='APPLICANT'].swift").constant("X").build()).body().isEmpty()).isTrue();
    }

    @Test
    void noMatchOfARequiredRuleIsAnError() {
        assertThatThrownBy(() -> map(list(), body("$.parties[role='NONE'].swift").constant("X").required().build()))
                .isInstanceOfSatisfying(GatewayError.class, e -> {
                    assertThat(e.type()).isEqualTo(ErrorType.MAPPING_ERROR);
                    assertThat(e.details().toString()).contains("no item matches $.parties[role='NONE'].swift");
                });
    }

    @Test
    void aFilteredSourceGivesTheFirstMatch() {
        var out = map(body("$.swift").from("$.request.body.parties[role='ADVISING_BANK'].swift").build(),
                to(TargetType.HEADER, "X-Swift").from("$.request.body.parties[role='ADVISING_BANK' && country='ID'].swift").build(),
                body("$.none").from("$.request.body.parties[role='NONE'].swift").defaultValue("D").build());
        assertThat(out.body()).isEqualTo(mapper.readTree("{\"swift\":\"S1\",\"none\":\"D\"}"));
        assertThat(out.headers()).containsEntry("X-Swift", "S1");
    }

    @Test
    void aFilteredSourceIntoAListKeepsOnlyTheMatchesWithoutGaps() {
        var out = map(body("$.banks[*].country").from("$.request.body.parties[role='ADVISING_BANK'].country").build(),
                body("$.banks[*].swift").from("$.request.body.parties[role='ADVISING_BANK'].swift").build());
        assertThat(out.body()).isEqualTo(mapper.readTree(
                "{\"banks\":[{\"country\":\"ID\",\"swift\":\"S1\"},{\"country\":\"SG\"}]}"));
    }

    @Test
    void removesAFieldOrAWholeItem() {
        assertThat(swifts(map(list(), remove("$.parties[role='ADVISING_BANK'].swift")).body())).containsExactly("S0", "-", "-");
        assertThat(swifts(map(list(), remove("$.parties[role='ADVISING_BANK']")).body())).containsExactly("S0");
        assertThat(ctx.read("$.request")).isEqualTo(mapper.readTree(REQUEST));
    }

    @Test
    void theValueMayUseDoubleQuotes() {
        ctx = new ExecutionContext("F1", "corr-1", Map.of(), (ObjectNode) mapper.readTree("""
                {"body":{"files":[{"filename":"other.pdf","text":"a"},{"filename":"sample.pdf","text":"b"},{"text":"c"}]}}"""));
        var out = map(body("$.files").from("$.request.body.files").build(),
                body("$.files[filename=\"sample.pdf\"].text").constant("my-value").build());
        assertThat(out.body()).isEqualTo(mapper.readTree("""
                {"files":[{"filename":"other.pdf","text":"a"},{"filename":"sample.pdf","text":"my-value"},{"text":"c"}]}"""));
        assertThat(JsonPath.compile("$.a[x=\"it's \"\"ok\"\"\"]")).isEqualTo(JsonPath.compile("$.a[x='it''s \"ok\"']"));
    }

    @Test
    void aFilterMayHoldBracketsAndQuotes() {
        JsonPath p = JsonPath.compile("$.a[ x == 'it''s ]' and n = 1.50 && ok=true ].b[*]");
        assertThat(p).hasToString("$.a[ x == 'it''s ]' and n = 1.50 && ok=true ].b[*]");
        assertThat(p).isEqualTo(JsonPath.compile("$.a[x='it''s ]' && n=1.5 && ok=true].b[*]"));
        assertThat(p.readAll(mapper.readTree("{\"a\":[{\"x\":\"it's ]\",\"n\":1.5,\"ok\":true,\"b\":[7]}]}"))).hasSize(1);
        assertThat(p.tail(1)).hasToString("$[x='it''s ]' && n=1.5 && ok=true].b[*]");
    }
}
