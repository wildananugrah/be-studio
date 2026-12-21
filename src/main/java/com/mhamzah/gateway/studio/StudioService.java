package com.mhamzah.gateway.studio;

import com.mhamzah.gateway.config.ConfigCompiler;
import com.mhamzah.gateway.config.ConfigLoader;
import com.mhamzah.gateway.config.ConfigRows;
import com.mhamzah.gateway.config.ConfigValidationException;
import com.mhamzah.gateway.config.FlowDefinition;
import com.mhamzah.gateway.config.FlowRegistry;
import com.mhamzah.gateway.config.FlowRegistryHolder;
import com.mhamzah.gateway.config.GatewayProperties;
import com.mhamzah.gateway.config.StepDefinition;
import com.mhamzah.gateway.sql.SqlDatasources;
import com.mhamzah.gateway.storage.FileStore;
import com.mhamzah.gateway.storage.FileStores;
import com.mhamzah.gateway.storage.StorageKeys;
import com.mhamzah.gateway.extension.BodyCodec;
import com.mhamzah.gateway.extension.ErrorHandler;
import com.mhamzah.gateway.extension.ExecutionContext;
import com.mhamzah.gateway.extension.FieldHandler;
import com.mhamzah.gateway.extension.GatewayError;
import com.mhamzah.gateway.extension.LookupErrorHandler;
import com.mhamzah.gateway.extension.MessageHandler;
import com.mhamzah.gateway.mapping.CompiledRule;
import com.mhamzah.gateway.mapping.JsonValues;
import com.mhamzah.gateway.mapping.JsonPath;
import com.mhamzah.gateway.mapping.MappedMessage;
import com.mhamzah.gateway.mapping.MappingEngine;
import com.mhamzah.gateway.mapping.TargetType;
import com.mhamzah.gateway.studio.StudioConfig.Flow;
import com.mhamzah.gateway.studio.StudioConfig.Step;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import javax.sql.DataSource;
import org.springframework.beans.factory.ListableBeanFactory;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/** What Gateway Studio does with the configuration: read it, check a draft, preview a mapping, save and reload. */
public class StudioService {

    /** Converters with the arguments a developer usually starts from (see {@code Converters}). */
    static final List<String> CONVERTERS = List.of("TO_STRING", "TO_NUMBER", "TO_BOOLEAN", "TRIM", "UPPER", "LOWER",
            "PAD_LEFT:12:0", "PAD_RIGHT:12: ", "SUBSTRING:0:6", "DATE_FORMAT:yyyyMMdd:dd/MM/yyyy", "DECIMAL_SCALE:2");

    private final ConfigLoader loader;
    private final ConfigCompiler compiler;
    private final FlowRegistryHolder holder;
    private final MappingEngine mapping;
    private final ListableBeanFactory beans;
    private final GatewayProperties properties;
    private final StudioWriter writer;
    private final TransactionTemplate tx;

    public StudioService(ConfigLoader loader, ConfigCompiler compiler, FlowRegistryHolder holder, MappingEngine mapping,
            ListableBeanFactory beans, GatewayProperties properties, DataSource dataSource,
            PlatformTransactionManager txManager) {
        this.loader = loader;
        this.compiler = compiler;
        this.holder = holder;
        this.mapping = mapping;
        this.beans = beans;
        this.properties = properties;
        this.writer = new StudioWriter(dataSource, properties.db());
        this.tx = new TransactionTemplate(txManager);
        this.dialect = dialect(dataSource);
    }

    private final ApplicationExport.Dialect dialect;

    private static ApplicationExport.Dialect dialect(DataSource dataSource) {
        try (java.sql.Connection c = dataSource.getConnection()) {
            return c.getMetaData().getDatabaseProductName().toLowerCase(java.util.Locale.ROOT).contains("oracle")
                    ? ApplicationExport.Dialect.ORACLE : ApplicationExport.Dialect.POSTGRES;
        } catch (java.sql.SQLException e) {
            return ApplicationExport.Dialect.POSTGRES;
        }
    }

    /**
     * A downstream body as the response mapping sees it: JSON as it is; XML / SOAP decoded by {@code codec} (a
     * BodyCodec bean; empty = soapCodec for an envelope, else xmlCodec).
     *
     * @throws IllegalArgumentException when it cannot be decoded
     */
    public JsonNode decode(String codec, String text) {
        String t = text == null ? "" : text.strip();
        if (t.isEmpty()) {
            throw new IllegalArgumentException("nothing to decode");
        }
        String name = codec == null || codec.isBlank()
                ? (t.startsWith("<") ? (t.contains("Envelope") ? "soapCodec" : "xmlCodec") : "jsonCodec") : codec.strip();
        BodyCodec bean;
        try {
            bean = beans.getBean(name, BodyCodec.class);
        } catch (org.springframework.beans.BeansException e) {
            throw new IllegalArgumentException("no BodyCodec bean '" + name + "'");
        }
        JsonNode out;
        try {
            out = bean.decode(t, new java.util.TreeMap<>(String.CASE_INSENSITIVE_ORDER));
        } catch (RuntimeException e) {
            throw new IllegalArgumentException(name + " cannot decode it: " + e.getMessage());
        }
        if (out == null) {
            throw new IllegalArgumentException(name + " cannot decode it");
        }
        return out;
    }

    /** An exported file: its name, media type and content. */
    public record Export(String filename, String contentType, String content) {}

    /**
     * One application of the saved configuration as {@code json} (Studio can import it), {@code sql} (a script for
     * this gateway's database type) or {@code liquibase} (a changelog using the {@code tbl.*} properties).
     *
     * @throws IllegalArgumentException for an unknown application or format
     */
    public Export exportApplication(String code, String format, String exportedFrom) {
        return export(ApplicationExport.bundle(load(), code), "APP_" + code, format, exportedFrom);
    }

    /**
     * Only the flows with these codes (and the shared items they use), in the same formats as
     * {@link #exportApplication}: applying it replaces just these flows, the other flows of their applications stay.
     *
     * @throws IllegalArgumentException for no or an unknown flow code, or an unknown format
     */
    public Export exportFlows(List<String> codes, String format, String exportedFrom) {
        ApplicationExport.Bundle bundle = ApplicationExport.flowsBundle(load(), codes);
        String name = bundle.flows().size() == 1 ? bundle.flows().getFirst().code() : bundle.flows().size() + "-flows";
        return export(bundle, "FLOWS_" + name, format, exportedFrom);
    }

    private Export export(ApplicationExport.Bundle bundle, String prefix, String format, String exportedFrom) {
        String stamp = java.time.LocalDateTime.now().format(java.time.format.DateTimeFormatter.ofPattern("yyyyMMdd-HHmm"));
        String base = prefix + "_" + stamp;
        return switch (format == null ? "" : format.toLowerCase(java.util.Locale.ROOT)) {
            case "json" -> new Export(base + ".json", "application/json", ApplicationExport.json(bundle, exportedFrom));
            case "sql" -> new Export(base + "_" + dialect.name().toLowerCase(java.util.Locale.ROOT) + ".sql",
                    "application/sql", ApplicationExport.sql(bundle, dialect, properties.db().tables(), exportedFrom));
            case "liquibase" -> new Export(base + ".xml", "application/xml", ApplicationExport.liquibase(bundle, exportedFrom));
            default -> throw new IllegalArgumentException("format must be json, sql or liquibase");
        };
    }

    /**
     * Tries a storage's settings (unsaved ones too): the directory is writable or can be created, or the S3 bucket
     * answers with these credentials. {@code ${...}} placeholders are resolved like on a reload. Writes nothing.
     */
    public Map<String, Object> checkStorage(StudioConfig.Storage s) {
        Map<String, Object> out = new java.util.LinkedHashMap<>();
        org.springframework.core.env.Environment env = beans.getBean(org.springframework.core.env.Environment.class);
        java.util.function.UnaryOperator<String> resolve = v -> v == null || v.isBlank() ? null : env.resolveRequiredPlaceholders(v.strip());
        try {
            boolean s3 = "S3".equalsIgnoreCase(s.type());
            GatewayProperties.FileStorage cfg = new GatewayProperties.FileStorage(s3 ? "s3" : "local",
                    resolve.apply(s.baseDir()), resolve.apply(s.bucket()), resolve.apply(s.prefix()),
                    resolve.apply(s.region()), resolve.apply(s.endpoint()), resolve.apply(s.accessKey()),
                    resolve.apply(s.secretKey()), Boolean.TRUE.equals(s.pathStyle()), List.of(), null);
            try (FileStore store = FileStores.temporary(s.code() == null ? "CHECK" : s.code(), cfg)) {
                out.put("ok", true);
                out.put("location", store.location());
                out.put("message", store.check(java.time.Duration.ofSeconds(10)));
            }
        } catch (RuntimeException e) {
            out.put("ok", false);
            out.put("message", e.getMessage());
        }
        return out;
    }

    /** The configuration as stored in the database, with its version. */
    public StudioConfig load() {
        StudioConfig config = StudioRows.fromRows(loader.load(), writer.schemaDescriptions());
        return config.withVersion(version(config));
    }

    /** Every problem a save of {@code draft} would be rejected with; empty when it is valid. */
    public List<String> validate(StudioConfig draft) {
        return problems(StudioRows.toRows(draft));
    }

    private List<String> problems(ConfigRows rows) {
        List<String> errors = new ArrayList<>(StudioRows.problems(rows));
        try {
            compiler.compile(withoutEmptySchemas(rows));
        } catch (ConfigValidationException e) {
            e.errors().stream().filter(m -> !errors.contains(m)).forEach(errors::add);
        }
        return errors;
    }

    /**
     * Schemas and error maps without text are already reported by {@link StudioRows#problems}; the compiler cannot
     * parse them.
     */
    private static ConfigRows withoutEmptySchemas(ConfigRows rows) {
        return new ConfigRows(rows.flows(), rows.steps(), rows.rules(), rows.lookups(),
                rows.schemas().stream().filter(x -> x.schemaText() != null && !x.schemaText().isBlank()).toList(),
                rows.targets(), rows.targetHeaders(), rows.storages(), rows.applications(), rows.responses(),
                rows.errorMaps().stream().filter(m -> m.entries() != null && !m.entries().isBlank()).toList());
    }

    /** Outcome of {@link #save}. */
    public sealed interface SaveResult {
        record Saved(FlowRegistry registry, String version) implements SaveResult {}

        record Invalid(List<String> errors) implements SaveResult {}

        /** The database changed since {@code baseVersion} was read. */
        record Conflict(String currentVersion) implements SaveResult {}
    }

    /**
     * Replaces the config rows with {@code draft} and reloads, if the database is still at {@code baseVersion} and
     * the draft is valid. Nothing is written otherwise.
     */
    public synchronized SaveResult save(StudioConfig draft, String baseVersion) {
        String currentVersion = load().version();
        if (!Objects.equals(baseVersion, currentVersion)) {
            return new SaveResult.Conflict(currentVersion);
        }
        ConfigRows rows = StudioRows.toRows(draft);
        List<String> errors = problems(rows);
        if (!errors.isEmpty()) {
            return new SaveResult.Invalid(errors);
        }
        Map<String, String> descriptions = new HashMap<>();
        draft.schemas().forEach(x -> descriptions.put(x.code(),
                x.description() == null || x.description().isBlank() ? null : x.description()));
        tx.executeWithoutResult(status -> writer.replace(rows, descriptions));
        FlowRegistry registry = holder.reload();
        return new SaveResult.Saved(registry, load().version());
    }

    /**
     * Runs the mapping rules of one step ({@code STEP_REQUEST}) or of the flow response ({@code step} null) of
     * {@code flowCode} in {@code draft} against {@code sample}, a context of the form
     * {@code {"request": {...}, "steps": {"name": {...}}}}, with the real converters, lookups and field handlers.
     * Each rule is also run on its own so its result can be shown next to it.
     */
    public Preview preview(StudioConfig draft, String flowCode, String step, JsonNode sample) {
        return preview(draft, flowCode, step, null, sample);
    }

    /** Like {@link #preview(StudioConfig, String, String, JsonNode)}; {@code response} names a named response. */
    public Preview preview(StudioConfig draft, String flowCode, String step, String response, JsonNode sample) {
        Flow flow = draft.flows().stream().filter(f -> Objects.equals(f.code(), flowCode)).findFirst().orElse(null);
        if (flow == null) {
            return Preview.failed(List.of("unknown flow '" + flowCode + "'"));
        }
        // only this flow, enabled with all its steps, so it compiles even while switched off
        Flow only = new Flow(flow.code(), flow.name(), flow.method(), flow.path(), flow.requestSchema(),
                flow.responseSchema(), flow.requestHandler(), flow.responseHandler(), flow.errorHandler(),
                flow.successStatus(), flow.timeoutMs(), flow.auditMode(), true,
                flow.steps().stream().map(StudioService::enabled).toList(), flow.response(), null, flow.responses(),
                flow.schemaValidation(), flow.serviceCode(), flow.requestValidation());
        StudioConfig single = new StudioConfig(null, List.of(only), draft.targets(), draft.lookups(), draft.schemas(),
                draft.storages(), List.of(), draft.errorMaps());
        FlowRegistry registry;
        try {
            registry = compiler.compile(withoutEmptySchemas(StudioRows.toRows(single)));
        } catch (ConfigValidationException e) {
            return Preview.failed(e.errors());
        }
        FlowDefinition def = registry.flows().getFirst();
        List<CompiledRule> rules;
        if (response != null && !response.isBlank()) {
            FlowDefinition.Response named = def.responses().get(response);
            if (named == null) {
                return Preview.failed(List.of("unknown response '" + response + "'"));
            }
            rules = named.rules();
        } else if (step == null || step.isBlank()) {
            rules = def.responseRules();
        } else {
            StepDefinition s = def.allSteps().stream().filter(x -> x.name().equals(step)).findFirst().orElse(null);
            if (s == null) {
                return Preview.failed(List.of("unknown step '" + step + "'"));
            }
            rules = s.requestRules();
        }

        ExecutionContext ctx = context(flow.code(), registry, sample);
        ctx.putServiceCode(def.serviceCode());
        List<RuleResult> results = new ArrayList<>();
        for (CompiledRule rule : rules) {
            try {
                results.add(updatesItems(rule) ? RuleResult.ofUpdate(rule, mapping.apply(upTo(rule, rules), ctx))
                        : RuleResult.of(rule, mapping.apply(List.of(rule), ctx)));
            } catch (GatewayError e) {
                results.add(new RuleResult(null, false, message(e)));
            } catch (RuntimeException e) {
                results.add(new RuleResult(null, false, e.getMessage()));
            }
        }
        List<String> errors = new ArrayList<>();
        Output output = null;
        try {
            MappedMessage m = mapping.apply(rules, ctx);
            output = new Output(m.body(), m.headers(), m.query(), m.pathVariables(), m.status());
        } catch (GatewayError e) {
            errors.add(message(e));
        } catch (RuntimeException e) {
            errors.add(String.valueOf(e.getMessage()));
        }
        return new Preview(errors, results, output);
    }

    private static Step enabled(Step s) {
        return new Step(s.name(), s.order(), s.targetSystem(), s.method(), s.path(), s.condition(), s.success(),
                s.onFailure(), s.timeoutMs(), s.responseSchema(), s.requestHandler(), s.responseHandler(),
                s.bodyCodec(), true, s.rules(), s.sql(), s.bodyTemplate(), s.nextOnSuccess(), s.nextOnFailure(),
                s.responseExample(), s.cases(), s.responseValidation());
    }

    /** True for a rule that changes items of the body built so far, which means nothing on its own. */
    private static boolean updatesItems(CompiledRule rule) {
        return rule.targetType() == TargetType.BODY && rule.targetPath().hasFilter();
    }

    /** What the body is made of when {@code rule} runs: the copies, the rules before it and itself. */
    private static List<CompiledRule> upTo(CompiledRule rule, List<CompiledRule> rules) {
        int at = rules.indexOf(rule);
        List<CompiledRule> out = new ArrayList<>();
        for (int i = 0; i < rules.size(); i++) {
            TargetType type = rules.get(i).targetType();
            if (type == TargetType.COPY || i <= at && type == TargetType.BODY) {
                out.add(rules.get(i));
            }
        }
        return out;
    }

    private static ExecutionContext context(String flowCode, FlowRegistry registry, JsonNode sample) {
        JsonNode request = sample == null ? null : sample.get("request");
        ExecutionContext ctx = new ExecutionContext(flowCode, "preview-correlation-id", registry.lookups(),
                request instanceof ObjectNode o ? o.deepCopy() : JsonNodeFactory.instance.objectNode());
        if (sample != null && sample.get("error") instanceof ObjectNode error) {
            ctx.putError(error.deepCopy()); // an error response (error_handler RESPOND:<response>) maps from $.error
        }
        JsonNode steps = sample == null ? null : sample.get("steps");
        if (steps != null && steps.isObject()) {
            steps.properties().forEach(e -> {
                if (e.getValue() instanceof ObjectNode o) {
                    ctx.putStepResult(e.getKey(), o.deepCopy());
                }
            });
        }
        return ctx;
    }

    private static String message(GatewayError e) {
        return e.details().isEmpty() ? e.getMessage() : e.getMessage() + ": " + String.join("; ", e.details());
    }

    /** Result of {@link #preview}: compile or mapping errors, one result per rule and the combined output. */
    public record Preview(List<String> errors, List<RuleResult> rules, Output output) {
        static Preview failed(List<String> errors) {
            return new Preview(errors, List.of(), null);
        }
    }

    /** What one rule wrote ({@code written} false: nothing, e.g. the source was missing), or why it failed. */
    public record RuleResult(JsonNode value, boolean written, String error) {
        static RuleResult of(CompiledRule rule, MappedMessage m) {
            if (rule.targetType() == TargetType.COPY && rule.remappedBy() != null) {
                return new RuleResult(null, false, "not copied: " + rule.remappedBy() + " maps this field");
            }
            if (rule.targetType() == TargetType.REMOVE) {
                return new RuleResult(null, false, "removed after the other rules (see the preview)");
            }
            JsonNode value = switch (rule.targetType()) {
                case BODY, COPY -> rule.targetPath().wildcardCount() > 0
                        ? rule.targetPath().prefixBeforeWildcard().read(m.body())
                        : rule.targetPath().read(m.body());
                case HEADER -> text(m.headers().get(rule.targetName()));
                case QUERY -> text(m.query().get(rule.targetName()));
                case PATH -> text(m.pathVariables().get(rule.targetName()));
                case STATUS -> m.status() == null ? null : JsonNodeFactory.instance.numberNode(m.status());
                case REMOVE -> null;
                case FILE -> m.fileStep() == null ? null : JsonNodeFactory.instance.stringNode("file of step " + m.fileStep());
            };
            return new RuleResult(value, value != null, null);
        }

        /** A rule whose target has a filter: the value in the first item it matches. */
        static RuleResult ofUpdate(CompiledRule rule, MappedMessage m) {
            List<JsonPath> places = rule.targetPath().resolve(m.body());
            if (places.isEmpty()) {
                return new RuleResult(null, false, "no item matches; an earlier rule must write the list first");
            }
            JsonNode value = places.getFirst().read(m.body());
            return new RuleResult(value, value != null, null);
        }

        private static JsonNode text(String s) {
            return s == null ? null : JsonNodeFactory.instance.stringNode(s);
        }
    }

    /** {@code status}: what a STATUS rule set, null when none did. */
    public record Output(JsonNode body, Map<String, String> headers, Map<String, String> query, Map<String, String> path,
            Integer status) {}

    /** Names a developer can pick from: handler and codec beans, converters, application.yml targets. */
    public Map<String, Object> catalog() {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("apiBasePath", properties.apiBasePath());
        out.put("defaultFlowTimeoutMs", properties.defaultFlowTimeoutMs());
        out.put("defaultStepTimeoutMs", properties.defaultStepTimeoutMs());
        out.put("auditEnabled", properties.audit().enabled());
        out.put("assistantEnabled", properties.assistant().enabled());
        out.put("studioMode", properties.studio().viewOnly() ? "view-only" : "edit");
        out.put("messageHandlers", names(MessageHandler.class));
        out.put("fieldHandlers", names(FieldHandler.class));
        out.put("bodyCodecs", names(BodyCodec.class));
        List<Map<String, Object>> errorHandlers = new ArrayList<>();
        for (String name : names(ErrorHandler.class)) {
            Map<String, Object> h = new LinkedHashMap<>();
            h.put("name", name);
            if (beans.getBean(name) instanceof LookupErrorHandler l) {
                h.put("lookupCode", l.translatingLookupCode());
                h.put("codePath", l.downstreamCodePath());
            }
            errorHandlers.add(h);
        }
        out.put("errorHandlers", errorHandlers);
        out.put("converters", CONVERTERS);
        out.put("targetTypes", Arrays.stream(TargetType.values()).map(Enum::name).toList());
        List<Map<String, Object>> configTargets = new ArrayList<>();
        properties.targetSystems().forEach((code, t) -> {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("code", code);
            m.put("baseUrl", t.baseUrl());
            m.put("connectTimeoutMs", t.connectTimeoutMs());
            m.put("readTimeoutMs", t.readTimeoutMs());
            m.put("bodyCodec", t.bodyCodec());
            m.put("headers", t.staticHeaders().keySet());
            configTargets.add(m);
        });
        out.put("configTargets", configTargets);
        SqlDatasources sql = beans.getBeanProvider(SqlDatasources.class).getIfAvailable(SqlDatasources::none);
        out.put("sqlDatasources", sql.describe());
        out.put("sqlMaxRows", sql.maxRows());
        FileStores stores = beans.getBeanProvider(FileStores.class).getIfAvailable(FileStores::none);
        out.put("configStorages", stores.describe());
        out.put("storageKeyVariables", new java.util.TreeSet<>(StorageKeys.BUILT_INS));
        return out;
    }

    private List<String> names(Class<?> type) {
        return Arrays.stream(beans.getBeanNamesForType(type)).sorted().toList();
    }

    /** SHA-256 of the canonical JSON of {@code config} without its version. */
    static String version(StudioConfig config) {
        try {
            byte[] json = JsonValues.MAPPER.writeValueAsString(config.withVersion(null)).getBytes(StandardCharsets.UTF_8);
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(json)).substring(0, 16);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
