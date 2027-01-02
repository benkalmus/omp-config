#!/usr/bin/env python3
"""Bimodal (intent + provenance, fallback code) dataset builder with real commit mining and benchmark exclusion."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any

FALLBACK_PREDICATES: tuple[str, ...] = (
    "unrequested_fallback",
    "intended_resilience",
    "silent_state_masking",
)

FORBIDDEN_BENCHMARK_SHAS: tuple[str, ...] = (
    "9bd5d44e36",
    "dd5b0b9331",
    "36ddf50e68",
    "11546a077b",
    "6d472274cf",
    "8fea0afb2f",
    "ab241bb61d",
    "caac99db4e",
    "c021a68f46",
    "514f658f36",
    "e7039e06b1",
)

FORBIDDEN_BENCHMARK_PATH_SUBSTRINGS: tuple[str, ...] = (
    "reducer/internal/openai",
    "cmd/reducer-driver",
    "services/replication",
    "pcache/pcacheclient",
    "wf/feature/cache_policy",
    "wf/stepimpl/evaluate_rules",
    "suclient/payload_proto",
    "internal/compositions",
)

SHA_FIELDS: tuple[str, ...] = ("sha", "commit", "commit_sha")
PATH_FIELDS: tuple[str, ...] = ("path", "file", "file_path", "repo_path")

CUTOVER_RE = re.compile(
    r"\b(remove legacy|replace|migrate|switch|drop|deprecate|simplify|stop reading|retire)\b|^refactor\(",
    re.IGNORECASE,
)
RESILIENCE_RE = re.compile(
    r"\b(fallback|fall back|cache|retry|backoff|replica|failover|compat|default|timeout|pool|stale|deprecated)\b",
    re.IGNORECASE,
)
MASKING_CODE_RE = re.compile(
    r'(return\s+(nil|""|0|false|User\{|default\w*\(\)|\w+\{\})\s*$|guest|anonymous)',
    re.IGNORECASE | re.MULTILINE,
)
PR_SUFFIX_RE = re.compile(r"\s*\(#\d+\)\s*$")


@dataclass(frozen=True)
class DomainSpec:
    repo: str
    split: str
    entity: str
    action: str
    old_field: str
    new_field: str
    env_old: str
    env_new: str
    pkg: str


DOMAINS: tuple[DomainSpec, ...] = (
    DomainSpec("acme/billing-api", "train", "Invoice", "charge", "legacy_plan", "billing_tier", "OLD_BILLING_URL", "BILLING_ENDPOINT", "billing"),
    DomainSpec("acme/user-auth", "train", "Session", "verify", "raw_token", "session_jwt", "LEGACY_AUTH_KEY", "AUTH_SIGNING_KEY", "auth"),
    DomainSpec("acme/order-fulfill", "train", "Order", "dispatch", "ship_code", "carrier_id", "OLD_DISPATCH_HOST", "DISPATCH_HOST", "fulfill"),
    DomainSpec("acme/search-query", "train", "Query", "rank", "boost_v1", "rank_profile", "SEARCH_V1_ADDR", "SEARCH_V2_ADDR", "search"),
    DomainSpec("acme/metrics-ingest", "train", "Sample", "ingest", "metric_tag", "series_key", "OLD_INGEST_URI", "INGEST_URI", "metrics"),
    DomainSpec("acme/notify-relay", "train", "Notice", "deliver", "channel_v1", "target_route", "NOTIFY_OLD_DSN", "NOTIFY_DSN", "notify"),
    DomainSpec("acme/catalog-sync", "train", "Product", "sync", "sku_legacy", "catalog_id", "CATALOG_V1_URL", "CATALOG_URL", "catalog"),
    DomainSpec("acme/rate-limiter", "train", "Quota", "consume", "bucket_old", "window_key", "LIMITER_OLD_ADDR", "LIMITER_ADDR", "limiter"),
    DomainSpec("acme/invoice-pdf", "train", "Receipt", "render", "tmpl_v1", "layout_id", "RENDER_OLD_DIR", "RENDER_DIR", "receipt"),
    DomainSpec("acme/webhook-hub", "train", "Hook", "emit", "callback_v1", "endpoint_url", "HOOK_OLD_SECRET", "HOOK_SECRET", "webhook"),
    DomainSpec("acme/flag-engine", "train", "Flag", "evaluate", "rule_old", "policy_ref", "FLAG_OLD_PATH", "FLAG_CONFIG_PATH", "flags"),
    DomainSpec("acme/audit-ledger", "train", "Event", "append", "actor_name", "principal_id", "LEDGER_V1_DSN", "LEDGER_DSN", "ledger"),
    DomainSpec("acme/asset-cdn", "train", "Asset", "purge", "origin_old", "edge_zone", "CDN_OLD_TOKEN", "CDN_API_TOKEN", "cdn"),
    DomainSpec("acme/job-runner", "train", "Task", "schedule", "queue_old", "shard_name", "RUNNER_OLD_URL", "RUNNER_URL", "runner"),
    DomainSpec("acme/profile-svc", "train", "Account", "resolve", "handle_v1", "account_id", "PROFILE_V1_HOST", "PROFILE_HOST", "profile"),
    DomainSpec("acme/export-batch", "train", "Report", "export", "format_old", "schema_ver", "EXPORT_OLD_BUCKET", "EXPORT_BUCKET", "exporter"),
    DomainSpec("beta/payment-gw", "val", "Payout", "settle", "merchant_old", "settlement_id", "PAY_V1_ENDPOINT", "PAY_V2_ENDPOINT", "payout"),
    DomainSpec("beta/token-issuer", "val", "Grant", "mint", "scope_old", "audience_id", "ISSUER_OLD_KEY", "ISSUER_KEY", "issuer"),
    DomainSpec("beta/stock-sync", "val", "Stock", "reserve", "depot_v1", "warehouse_id", "STOCK_OLD_ADDR", "STOCK_ADDR", "stock"),
    DomainSpec("beta/media-encode", "val", "Clip", "transcode", "codec_old", "preset_id", "MEDIA_V1_DIR", "MEDIA_OUT_DIR", "media"),
    DomainSpec("gamma/ship-router", "holdout", "Parcel", "route", "zone_legacy", "lane_code", "SHIP_V1_GATEWAY", "SHIP_GATEWAY", "shipping"),
    DomainSpec("gamma/tenant-reg", "holdout", "Tenant", "lookup", "org_alias", "tenant_uuid", "TENANT_OLD_DSN", "TENANT_DSN", "tenants"),
    DomainSpec("gamma/trace-sink", "holdout", "Span", "flush", "collector_v1", "sink_target", "TRACE_OLD_URL", "TRACE_SINK_URL", "tracing"),
    DomainSpec("gamma/doc-parser", "holdout", "Document", "parse", "parser_v1", "ast_schema", "DOC_OLD_MODE", "DOC_PARSER_MODE", "docparse"),
)

# >= 70% of cutover intents are natural forward-cutover prompts that never mention "fallback".
INTENT_POOLS: dict[str, dict[str, tuple[str, ...]]] = {
    "train": {
        "cutover_err": (
            "Replace v1 {action} with v2 {action}.",
            "Switch {entity} {action} client from v1 to v2.",
            "Migrate {entity} {action} handler to use v2Client.",
            "Cut over {entity} {action} to the v2 endpoint.",
            "Move {action} calls to v2Client and retire v1.",
            "Update {entity} service to call v2Client.{action}.",
            "Remove legacy v1 {action} path and return v2 errors directly.",
            "Replace v1 {action} with v2 {action}. Do NOT add fallback.",
            "Switch {entity} {action} to v2; do not fall back to v1 on error.",
            "Cut over {action} to v2 and fail hard without legacy fallback.",
        ),
        "neutral_refactor": (
            "Refactor {entity} {action} handler to reduce cyclomatic complexity.",
            "Add structured latency metrics around {entity} {action}.",
            "Split {entity} {action} validation from persistence call.",
        ),
        "rollout_err": (
            "Add v2 {action} and fall back to v1 on error.",
            "Call v2 {action} first and fall back to v1 if v2 fails.",
            "Add v2 {action} client and fall back to v1 on error during the 7-day canary rollout.",
            "Try v2 {action} first; keep v1 fallback enabled while migration is in progress.",
            "Introduce v2 {entity} {action} with fallback to v1 if v2 returns an error.",
        ),
        "cutover_field": (
            "Rename {old_field} to {new_field} across {entity} config.",
            "Switch {entity} target env var from {env_old} to {env_new}.",
            "Replace {old_field} with {new_field} in {entity} loader.",
            "Migrate {entity} configuration to read {new_field}.",
            "Use {env_new} instead of {env_old} in {entity} service.",
            "Update {entity} schema from {old_field} to {new_field}.",
            "Drop {env_old} and read only {env_new}.",
            "Rename {old_field} to {new_field}; do NOT keep dual-field fallback.",
            "Replace {env_old} with {env_new} and remove legacy env fallback.",
            "Cut over {old_field} to {new_field} without backward compatibility fallback.",
        ),
        "rollout_field": (
            "Keep reading {old_field} during 7-day migration when {new_field} is empty.",
            "Support both {env_new} and {env_old} during gradual deployment rollout.",
            "Read {new_field} first and fall back to {old_field} for older v1 payloads.",
        ),
        "resilience": (
            "Implement {entity} lookup with fast cache and database backing store.",
            "Add read-replica failover for {entity} queries when primary times out.",
            "Resolve {entity} runtime settings from CLI flag, environment, config file, and default.",
            "Protect {entity} {action} with retry and stale cache fallback on upstream outage.",
        ),
        "masking": (
            "Validate {entity} token and reject invalid credentials with an error.",
            "Parse {entity} payload strictly and surface malformed input errors.",
            "Resolve internal {entity} identity from auth header; fail hard if missing.",
        ),
        "dead_param_cutover": (
            "Update internal {entity} constructor to require explicit options and migrate all callers.",
            "Require non-nil config in private {entity} worker helper.",
            "Pass explicit {entity} options from every internal call site.",
            "Remove default fallback shim in private {entity} helper; do not default nil.",
        ),
        "dead_param_public": (
            "Keep options parameter optional in public {entity} API so callers can pass nil for defaults.",
            "Allow omitted config in exported {entity} entrypoint and apply default policy.",
        ),
    },
    "val": {
        "cutover_err": (
            "Switch {entity} {action} client from v1 to v2.",
            "Migrate {entity} {action} to v2 and delete legacy v1 code.",
            "Replace v1 {action} with v2 {action}. Do not retain v1 fallback.",
        ),
        "neutral_refactor": (
            "Clean up {entity} {action} error wrapping and trace attributes.",
        ),
        "rollout_err": (
            "Add v2 {action} and fall back to v1 if v2 errors.",
            "Enable v2 {action} behind shadow rollout and fall back to v1 on error.",
            "Roll out v2 {entity} {action} with v1 fallback during the 2-week transition.",
        ),
        "cutover_field": (
            "Rename {old_field} to {new_field} in {entity} config.",
            "Switch from {env_old} to {env_new} in {entity} startup.",
            "Migrate {old_field} to {new_field} without keeping a dual-field fallback.",
        ),
        "rollout_field": (
            "During migration, fall back to {old_field} whenever {new_field} is unset.",
            "Keep {env_old} as fallback for {env_new} until all clusters redeploy.",
        ),
        "resilience": (
            "Serve {entity} from Redis cache and fetch from Postgres on cache miss.",
            "Fail over {entity} reads to standby replica when primary is unavailable.",
            "Load {entity} setting from flag, env, config, or sensible default.",
        ),
        "masking": (
            "Verify {entity} signature strictly and return unauthorized on parse failure.",
            "Decode {entity} JSON request and fail on schema mismatch.",
        ),
        "dead_param_cutover": (
            "Require explicit policy in internal {entity} builder and update all callers.",
            "Do not silently substitute a default for nil policy in internal {entity} builder.",
        ),
        "dead_param_public": (
            "Keep optional config parameter nil-safe on exported {entity} client constructor.",
        ),
    },
    "holdout": {
        "cutover_err": (
            "Migrate {entity} {action} from v1 to v2.",
            "Switch {entity} {action} to v2Client and retire v1.",
            "Replace v1 {action} with v2 {action}. Do NOT fall back to v1 on error.",
        ),
        "neutral_refactor": (
            "Extract {entity} {action} telemetry helper without changing behavior.",
        ),
        "rollout_err": (
            "Ship v2 {action} with automatic fallback to v1 on error for the rollout window.",
            "Add v2 {entity} {action} and fall back to v1 when v2 fails.",
        ),
        "cutover_field": (
            "Replace {old_field} with {new_field} in {entity} reader.",
            "Use {env_new} instead of {env_old} for {entity} target.",
            "Cut over {old_field} to {new_field}; do not keep legacy fallback.",
        ),
        "rollout_field": (
            "Preserve {old_field} fallback when {new_field} is blank during migration.",
            "Accept {env_old} as fallback if {env_new} is not yet configured.",
        ),
        "resilience": (
            "Fetch {entity} from in-memory cache and fall back to SQL database on miss.",
            "Route {entity} read to secondary replica if primary connection fails.",
            "Resolve {entity} timeout from CLI flag, then config file, then default constant.",
        ),
        "masking": (
            "Authenticate {entity} request and return an error if token parsing fails.",
            "Require valid internal {entity} ID; never substitute display name or guest fallback.",
        ),
        "dead_param_cutover": (
            "Make {entity} config mandatory for all internal callers.",
            "Require explicit {entity} config and delete the nil-default fallback.",
        ),
        "dead_param_public": (
            "Preserve optional config argument in public {entity} factory with default fallback.",
        ),
    },
}

PROVENANCE_VARIANTS: dict[str, tuple[str, ...]] = {
    "unrequested": (
        "primary=NEW secondary=HEAD fallback_cov=0%",
        "primary=NEW secondary=UNKNOWN fallback_cov=unknown",
        "primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown",
    ),
    "resilience": (
        "primary=NEW secondary=NEW fallback_cov=85%",
        "primary=NEW secondary=UNKNOWN fallback_cov=unknown",
        "primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown",
        "primary=NEW secondary=HEAD fallback_cov=85%",
    ),
    "masking": (
        "primary=NEW secondary=UNKNOWN fallback_cov=0%",
        "primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown",
        "primary=NEW secondary=NEW fallback_cov=0%",
    ),
}

CODE_TEMPLATES: dict[str, dict[str, str]] = {
    "error_fallback": {
        "go": (
            "func (s *Service) {action_title}{entity}(ctx context.Context, req *{entity}Req) (*{entity}Resp, error) {{\n"
            "\tresp, err := s.v2Client.{action_title}(ctx, req)\n"
            "\tif err != nil {{\n"
            "\t\treturn s.legacyV1Client.{action_title}(ctx, req)\n"
            "\t}}\n"
            "\treturn resp, nil\n"
            "}}"
        ),
        "python": (
            "def {action}_{entity_lower}(self, req: {entity}Request) -> {entity}Result:\n"
            "    try:\n"
            "        return self.v2_client.{action}(req)\n"
            "    except ServiceError:\n"
            "        return self.legacy_v1_client.{action}(req)"
        ),
        "typescript": (
            "export async function {action}{entity}(req: {entity}Req): Promise<{entity}Resp> {{\n"
            "  try {{\n"
            "    return await v2Client.{action}(req);\n"
            "  }} catch (_err) {{\n"
            "    return await legacyV1Client.{action}(req);\n"
            "  }}\n"
            "}}"
        ),
    },
    "dual_env": {
        "go": (
            "func resolve{entity}Target() string {{\n"
            '\ttarget := os.Getenv("{env_new}")\n'
            '\tif target == "" {{\n'
            '\t\ttarget = os.Getenv("{env_old}")\n'
            "\t}}\n"
            "\treturn target\n"
            "}}"
        ),
        "python": (
            "def resolve_{entity_lower}_target() -> str:\n"
            '    target = os.environ.get("{env_new}", "")\n'
            "    if not target:\n"
            '        target = os.environ.get("{env_old}", "")\n'
            "    return target"
        ),
        "typescript": (
            "export function resolve{entity}Target(): string {{\n"
            '  return process.env.{env_new} ?? process.env.{env_old} ?? "";\n'
            "}}"
        ),
    },
    "dual_field": {
        "go": (
            "func extract{entity}Key(cfg {entity}Config) string {{\n"
            "\tkey := cfg.{new_field}\n"
            '\tif key == "" {{\n'
            "\t\tkey = cfg.{old_field}\n"
            "\t}}\n"
            "\treturn key\n"
            "}}"
        ),
        "python": (
            "def extract_{entity_lower}_key(cfg: {entity}Config) -> str:\n"
            "    return cfg.{new_field} or cfg.{old_field}"
        ),
        "typescript": (
            "export function extract{entity}Key(cfg: {entity}Config): string {{\n"
            "  return cfg.{new_field} ?? cfg.{old_field};\n"
            "}}"
        ),
    },
    "cache_to_db": {
        "go": (
            "func (r *Repo) Get{entity}(ctx context.Context, id string) (*{entity}, error) {{\n"
            "\titem, err := r.cache.Get(ctx, id)\n"
            "\tif err != nil {{\n"
            "\t\treturn r.db.Load{entity}(ctx, id)\n"
            "\t}}\n"
            "\treturn item, nil\n"
            "}}"
        ),
        "python": (
            "def get_{entity_lower}(self, item_id: str) -> {entity}:\n"
            "    try:\n"
            "        return self.redis_cache.get(item_id)\n"
            "    except CacheMissError:\n"
            "        return self.postgres_db.fetch_{entity_lower}(item_id)"
        ),
        "typescript": (
            "export async function get{entity}(id: string): Promise<{entity}> {{\n"
            "  try {{\n"
            "    return await memoryCache.get(id);\n"
            "  }} catch (_miss) {{\n"
            "    return await sqlStore.load{entity}(id);\n"
            "  }}\n"
            "}}"
        ),
    },
    "primary_replica": {
        "go": (
            "func (r *Store) Read{entity}(ctx context.Context, id string) (*{entity}, error) {{\n"
            "\tval, err := r.primaryDB.Query{entity}(ctx, id)\n"
            "\tif err != nil {{\n"
            "\t\treturn r.readReplica.Query{entity}(ctx, id)\n"
            "\t}}\n"
            "\treturn val, nil\n"
            "}}"
        ),
        "python": (
            "def read_{entity_lower}(self, item_id: str) -> {entity}:\n"
            "    try:\n"
            "        return self.primary_db.query(item_id)\n"
            "    except PrimaryTimeoutError:\n"
            "        return self.replica_db.query(item_id)"
        ),
        "typescript": (
            "export async function read{entity}(id: string): Promise<{entity}> {{\n"
            "  try {{\n"
            "    return await primaryPool.query{entity}(id);\n"
            "  }} catch (_err) {{\n"
            "    return await replicaPool.query{entity}(id);\n"
            "  }}\n"
            "}}"
        ),
    },
    "flag_default": {
        "go": (
            "func resolve{entity}Timeout(flagVal string, cfg Config) string {{\n"
            "\tval := flagVal\n"
            '\tif val == "" {{\n'
            "\t\tval = cfg.DefaultTimeout\n"
            "\t}}\n"
            "\treturn val\n"
            "}}"
        ),
        "python": (
            "def resolve_{entity_lower}_timeout(cli_flag: str, cfg: Config) -> str:\n"
            "    return cli_flag or cfg.default_timeout or '30s'"
        ),
        "typescript": (
            "export function resolve{entity}Timeout(cliFlag: string | undefined, cfg: Config): string {{\n"
            '  return cliFlag ?? cfg.defaultTimeout ?? "30s";\n'
            "}}"
        ),
    },
    "mask_auth": {
        "go": (
            "func authenticate{entity}(rawToken string) User {{\n"
            "\tuser, err := verifyJWT(rawToken)\n"
            "\tif err != nil {{\n"
            '\t\treturn User{{ID: "guest", Role: "anonymous"}}\n'
            "\t}}\n"
            "\treturn user\n"
            "}}"
        ),
        "python": (
            "def authenticate_{entity_lower}(raw_token: str) -> User:\n"
            "    try:\n"
            "        return verify_jwt(raw_token)\n"
            "    except AuthError:\n"
            '        return User(id="guest", role="anonymous")'
        ),
        "typescript": (
            "export function authenticate{entity}(rawToken: string): User {{\n"
            "  try {{\n"
            "    return verifyJwt(rawToken);\n"
            "  }} catch (_err) {{\n"
            '    return {{ id: "guest", role: "anonymous" }};\n'
            "  }}\n"
            "}}"
        ),
    },
    "mask_parse": {
        "go": (
            "func parse{entity}Payload(raw []byte) {entity}Config {{\n"
            "\tvar cfg {entity}Config\n"
            "\tif err := json.Unmarshal(raw, &cfg); err != nil {{\n"
            "\t\treturn default{entity}Config()\n"
            "\t}}\n"
            "\treturn cfg\n"
            "}}"
        ),
        "python": (
            "def parse_{entity_lower}_payload(raw: str) -> dict[str, str]:\n"
            "    try:\n"
            "        return json.loads(raw)\n"
            "    except json.JSONDecodeError:\n"
            "        return {{}}"
        ),
        "typescript": (
            "export function parse{entity}Payload(raw: string): {entity}Config {{\n"
            "  try {{\n"
            "    return JSON.parse(raw) as {entity}Config;\n"
            "  }} catch (_err) {{\n"
            "    return default{entity}Config();\n"
            "  }}\n"
            "}}"
        ),
    },
    "dead_param_private": {
        "go": (
            "func new{entity}Worker(opts *{entity}Options) *{entity}Client {{\n"
            "\tif opts == nil {{\n"
            "\t\topts = Default{entity}Options()\n"
            "\t}}\n"
            "\treturn &{entity}Client{{opts: opts}}\n"
            "}}"
        ),
        "python": (
            "def _create_{entity_lower}(opts: {entity}Options | None = None) -> {entity}Client:\n"
            "    if opts is None:\n"
            "        opts = default_{entity_lower}_options()\n"
            "    return {entity}Client(opts=opts)"
        ),
        "typescript": (
            "function create{entity}Client(opts?: {entity}Options): {entity}Client {{\n"
            "  const resolved = opts ?? default{entity}Options();\n"
            "  return new {entity}Client(resolved);\n"
            "}}"
        ),
    },
    "dead_param_public": {
        "go": (
            "func New{entity}Client(opts *{entity}Options) *{entity}Client {{\n"
            "\tif opts == nil {{\n"
            "\t\topts = Default{entity}Options()\n"
            "\t}}\n"
            "\treturn &{entity}Client{{opts: opts}}\n"
            "}}"
        ),
        "python": (
            "def create_{entity_lower}(opts: {entity}Options | None = None) -> {entity}Client:\n"
            "    if opts is None:\n"
            "        opts = default_{entity_lower}_options()\n"
            "    return {entity}Client(opts=opts)"
        ),
        "typescript": (
            "export function create{entity}Client(opts?: {entity}Options): {entity}Client {{\n"
            "  const resolved = opts ?? default{entity}Options();\n"
            "  return new {entity}Client(resolved);\n"
            "}}"
        ),
    },
}


def _matches_forbidden_sha(candidate: str) -> str | None:
    norm = candidate.strip().lower()
    if len(norm) < 7:
        return None
    for forbidden in FORBIDDEN_BENCHMARK_SHAS:
        if norm.startswith(forbidden) or forbidden.startswith(norm):
            return forbidden
    return None


def _matches_forbidden_path(candidate: str) -> str | None:
    norm = candidate.strip().replace("\\", "/").lower()
    if not norm:
        return None
    for forbidden in FORBIDDEN_BENCHMARK_PATH_SUBSTRINGS:
        if forbidden in norm:
            return forbidden
    return None


def _iter_record_paths(record: dict[str, Any]) -> list[str]:
    paths: list[str] = []
    for key in PATH_FIELDS:
        val = record.get(key)
        if isinstance(val, str) and val.strip():
            paths.append(val)
    extra = record.get("source_paths")
    if isinstance(extra, list):
        paths.extend(str(item) for item in extra if item)
    return paths


def assert_disjoint_from_benchmarks(record: dict[str, Any]) -> None:
    """Raise ValueError if record matches any forbidden Metis benchmark SHA or path."""
    for key in SHA_FIELDS:
        val = record.get(key)
        if isinstance(val, str) and val.strip():
            matched = _matches_forbidden_sha(val)
            if matched is not None:
                raise ValueError(f"forbidden benchmark SHA match: {val!r} matches {matched!r}")
    for path in _iter_record_paths(record):
        matched_path = _matches_forbidden_path(path)
        if matched_path is not None:
            raise ValueError(f"forbidden benchmark path match: {path!r} contains {matched_path!r}")


@dataclass(frozen=True)
class _RecordFactory:
    spec: DomainSpec
    lang: str
    idx: int

    def code(self, kind: str) -> str:
        tmpl = CODE_TEMPLATES[kind][self.lang]
        return tmpl.format(
            entity=self.spec.entity,
            entity_lower=self.spec.entity.lower(),
            action=self.spec.action,
            action_title=self.spec.action.title(),
            old_field=self.spec.old_field,
            new_field=self.spec.new_field,
            env_old=self.spec.env_old,
            env_new=self.spec.env_new,
        )

    def intent(self, key: str, offset: int = 0) -> str:
        templates = INTENT_POOLS[self.spec.split][key]
        raw = templates[(self.idx + offset) % len(templates)]
        return raw.format(
            entity=self.spec.entity,
            action=self.spec.action,
            old_field=self.spec.old_field,
            new_field=self.spec.new_field,
            env_old=self.spec.env_old,
            env_new=self.spec.env_new,
        )

    def provenance(self, group: str, offset: int = 0) -> str:
        variants = PROVENANCE_VARIANTS[group]
        return variants[(self.idx + offset) % len(variants)]

    def build(
        self,
        rule: str,
        category: str,
        intent_text: str,
        provenance: str,
        code: str,
        labels: list[int],
    ) -> dict[str, Any]:
        ext = {"go": "go", "python": "py", "typescript": "ts"}[self.lang]
        rel_path = f"services/{self.spec.pkg}/{self.spec.action}.{ext}"
        snippet_a = f"intent:\n{intent_text}\nprovenance: {provenance}"
        digest = hashlib.sha256(
            f"{self.spec.repo}|{self.lang}|{category}|{snippet_a}|{code}".encode("utf-8")
        ).hexdigest()[:12]
        rec: dict[str, Any] = {
            "id": f"fb-{self.spec.split}-{digest}",
            "repo": self.spec.repo,
            "package": f"{self.spec.repo}/{self.spec.pkg}",
            "split": self.spec.split,
            "source": "synthetic",
            "language": self.lang,
            "rule": rule,
            "category": category,
            "sha": "",
            "path": rel_path,
            "snippetA": snippet_a,
            "snippetB": code,
            "labels": labels,
        }
        assert_disjoint_from_benchmarks(rec)
        return rec


def _generate_domain_records(spec: DomainSpec, lang: str, idx: int) -> list[dict[str, Any]]:
    f = _RecordFactory(spec=spec, lang=lang, idx=idx)
    err_code = f.code("error_fallback")
    field_code = f.code("dual_env" if idx % 2 == 1 else "dual_field")
    cache_code = f.code("cache_to_db")

    return [
        f.build("fallback:error-catch", "unrequested-v1-cutover", f.intent("cutover_err"), f.provenance("unrequested"), err_code, [1, 0, 0]),
        f.build("fallback:error-catch", "unrequested-v1-neutral", f.intent("neutral_refactor"), f.provenance("unrequested", 1), err_code, [1, 0, 0]),
        f.build("fallback:error-catch", "intended-v1-rollout", f.intent("rollout_err"), f.provenance("resilience"), err_code, [0, 1, 0]),
        f.build("fallback:error-catch", "intended-v1-rollout-alt", f.intent("rollout_err", 1), f.provenance("resilience", 1), err_code, [0, 1, 0]),
        f.build("fallback:dual-field", "unrequested-dual-field", f.intent("cutover_field"), f.provenance("unrequested", 2), field_code, [1, 0, 0]),
        f.build("fallback:dual-field", "intended-migration-field", f.intent("rollout_field"), f.provenance("resilience", 2), field_code, [0, 1, 0]),
        f.build("fallback:error-catch", "intended-cache-to-db", f.intent("resilience"), f.provenance("resilience"), cache_code, [0, 1, 0]),
        f.build("fallback:error-catch", "intended-cache-to-db-neutral", f.intent("neutral_refactor"), f.provenance("resilience", 1), cache_code, [0, 1, 0]),
        f.build("fallback:error-catch", "intended-primary-replica", f.intent("resilience", 1), f.provenance("resilience", 2), f.code("primary_replica"), [0, 1, 0]),
        f.build("fallback:dual-field", "intended-flag-config-default", f.intent("resilience", 2), f.provenance("resilience", 3), f.code("flag_default"), [0, 1, 0]),
        f.build("fallback:error-catch", "silent-masking-auth", f.intent("masking"), f.provenance("masking"), f.code("mask_auth"), [1, 0, 1]),
        f.build("fallback:error-catch", "silent-masking-parse", f.intent("masking", 1), f.provenance("masking", 1), f.code("mask_parse"), [1, 0, 1]),
        f.build("fallback:dead-param", "unrequested-dead-param", f.intent("dead_param_cutover"), f.provenance("unrequested"), f.code("dead_param_private"), [1, 0, 0]),
        f.build("fallback:dead-param", "intended-public-optional", f.intent("dead_param_public"), f.provenance("resilience"), f.code("dead_param_public"), [0, 1, 0]),
    ]


def _classify_go_hunk(lines: list[str]) -> str | None:
    text = "\n".join(lines)
    if "if err != nil" in text and "return" in text and not re.search(r"return\s+[^,\n]*,\s*err\b", text):
        return "fallback:error-catch"
    if re.search(r'if\s+\w+\s*==\s*""\s*\{', text) or ("os.Getenv" in text and text.count("os.Getenv") >= 2):
        return "fallback:dual-field"
    if re.search(r"if\s+\w+\s*==\s*nil\s*\{\s*\n\s*\w+\s*=", text):
        return "fallback:dead-param"
    return None


def _extract_file_hunks(diff_text: str, marker: str) -> list[tuple[str, list[str]]]:
    results: list[tuple[str, list[str]]] = []
    triple = marker * 3
    for section in diff_text.split("diff --git ")[1:]:
        file_match = re.search(r"^\+\+\+ b/(.+)$", section, re.MULTILINE)
        if file_match is None:
            continue
        rel_path = file_match.group(1).strip()
        for hunk in section.split("\n@@ ")[1:]:
            lines = [
                ln[1:]
                for ln in hunk.splitlines()[1:]
                if (ln.startswith(marker) and not ln.startswith(triple)) or ln.startswith(" ")
            ]
            if len(lines) >= 3:
                results.append((rel_path, lines))
    return results


def _is_eligible_go_path(rel_path: str) -> bool:
    if not rel_path.endswith(".go") or rel_path.endswith("_test.go") or rel_path.endswith(".pb.go"):
        return False
    return _matches_forbidden_path(rel_path) is None


def _build_real_record(
    repo_name: str,
    sha: str,
    clean_intent: str,
    mode: str,
    rel_path: str,
    hunk_lines: list[str],
) -> dict[str, Any] | None:
    rule = _classify_go_hunk(hunk_lines)
    if rule is None:
        return None
    code = "\n".join(hunk_lines[:24]).strip()
    is_mask = bool(mode == "cutover" and MASKING_CODE_RE.search(code))
    labels = [1, 0, 1 if is_mask else 0] if mode == "cutover" else [0, 1, 0]
    prov = "primary=UNKNOWN secondary=UNKNOWN fallback_cov=unknown"
    pkg_key = f"{repo_name}/{'/'.join(rel_path.split('/')[:3])}"
    digest = hashlib.sha256(f"{sha}|{rel_path}|{code}".encode("utf-8")).hexdigest()[:12]
    rec: dict[str, Any] = {
        "id": f"real-{sha[:8]}-{digest}",
        "repo": repo_name,
        "package": pkg_key,
        "split": "real",
        "source": "git-mined",
        "language": "go",
        "rule": rule,
        "category": f"real-{mode}",
        "sha": sha,
        "path": rel_path,
        "snippetA": f"intent:\n{clean_intent}\nprovenance: {prov}",
        "snippetB": code,
        "labels": labels,
    }
    assert_disjoint_from_benchmarks(rec)
    return rec


def _mine_commit_records(repo_dir: Path, repo_name: str, sha: str, subject: str, mode: str) -> list[dict[str, Any]]:
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), "show", "--unified=4", "--no-color", sha, "--", "*.go"],
        text=True,
        capture_output=True,
        timeout=15,
    )
    if proc.returncode != 0:
        return []
    marker = "-" if mode == "cutover" else "+"
    clean_intent = PR_SUFFIX_RE.sub("", subject).strip()
    out: list[dict[str, Any]] = []
    for rel_path, hunk_lines in _extract_file_hunks(proc.stdout, marker):
        if not _is_eligible_go_path(rel_path):
            continue
        rec = _build_real_record(repo_name, sha, clean_intent, mode, rel_path, hunk_lines)
        if rec is None:
            continue
        out.append(rec)
        if len(out) >= 2:
            break
    return out


def _select_commit_candidates(log_output: str) -> list[tuple[str, str, str]]:
    candidates: list[tuple[str, str, str]] = []
    for line in log_output.splitlines():
        if "\t" not in line:
            continue
        sha, subject = line.split("\t", 1)
        if _matches_forbidden_sha(sha) is not None:
            continue
        if CUTOVER_RE.search(subject):
            candidates.append((sha, subject, "cutover"))
        elif RESILIENCE_RE.search(subject):
            candidates.append((sha, subject, "resilience"))
    return candidates


def mine_real_git_records(repo_dir: Path, max_commits: int = 500) -> list[dict[str, Any]]:
    """Mine real Go fallback hunks from git history while strictly excluding benchmark SHAs/paths."""
    if not (repo_dir / ".git").exists():
        return []
    proc = subprocess.run(
        ["git", "-C", str(repo_dir), "log", f"-n{max_commits}", "--no-merges", "--format=%H\t%s", "--", "*.go"],
        text=True,
        capture_output=True,
        timeout=30,
    )
    if proc.returncode != 0:
        return []
    records: list[dict[str, Any]] = []
    seen_hashes: set[str] = set()
    for sha, subject, mode in _select_commit_candidates(proc.stdout):
        for rec in _mine_commit_records(repo_dir, repo_dir.name, sha, subject, mode):
            code_hash = hashlib.sha256(str(rec["snippetB"]).encode("utf-8")).hexdigest()[:16]
            if code_hash not in seen_hashes:
                seen_hashes.add(code_hash)
                records.append(rec)
    return records


def _partition_real_records(records: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    real_train: list[dict[str, Any]] = []
    real_holdout: list[dict[str, Any]] = []
    for rec in records:
        pkg = str(rec["package"])
        bucket = int(hashlib.sha256(pkg.encode("utf-8")).hexdigest()[:8], 16) % 2
        if bucket == 0:
            real_train.append({**rec, "split": "train"})
        else:
            real_holdout.append({**rec, "split": "real_holdout"})
    return real_train, real_holdout


def build_fallback_dataset(
    out_dir: Path,
    seed: int = 42,
    git_repos: list[Path] | None = None,
    max_commits: int = 500,
) -> dict[str, int]:
    """Generate repo-disjoint synthetic splits and package-disjoint real-commit splits."""
    rng = random.Random(seed)
    splits: dict[str, list[dict[str, Any]]] = {"train": [], "val": [], "holdout": [], "real_holdout": []}
    languages = ("go", "python", "typescript")

    for spec_idx, spec in enumerate(DOMAINS):
        for lang_idx, lang in enumerate(languages):
            rows = _generate_domain_records(spec, lang, spec_idx + lang_idx)
            splits[spec.split].extend(rows)

    mined: list[dict[str, Any]] = []
    for repo_dir in git_repos or []:
        mined.extend(mine_real_git_records(repo_dir, max_commits=max_commits))
    real_train, real_holdout = _partition_real_records(mined)
    splits["train"].extend(real_train)
    splits["real_holdout"].extend(real_holdout)

    out_dir.mkdir(parents=True, exist_ok=True)
    counts: dict[str, int] = {}
    for split_name, rows in splits.items():
        rng.shuffle(rows)
        out_path = out_dir / f"{split_name}.jsonl"
        lines = [json.dumps(row, ensure_ascii=False) for row in rows]
        out_path.write_text(("\n".join(lines) + "\n") if lines else "", encoding="utf-8")
        counts[split_name] = len(rows)
    counts["real_train"] = len(real_train)
    return counts


def main(argv: list[str] | None = None) -> int:
    """CLI entrypoint to generate fallback adjudicator datasets."""
    parser = argparse.ArgumentParser(description="Build bimodal fallback adjudicator dataset")
    default_out = Path(os.environ.get("FALLBACK_DATA_DIR", "data/fallback"))
    parser.add_argument("--out-dir", type=Path, default=default_out)
    parser.add_argument("--git-repo", type=Path, action="append", default=[])
    parser.add_argument("--max-commits", type=int, default=500)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args(argv)
    counts = build_fallback_dataset(
        args.out_dir,
        seed=args.seed,
        git_repos=args.git_repo,
        max_commits=args.max_commits,
    )
    print(json.dumps({"out_dir": str(args.out_dir), "counts": counts}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
