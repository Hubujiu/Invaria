//! Stateless bridge to rust-analyzer's macro-by-example parser. No WASI.
//! Each expansion runs in a fresh instance with bounded memory.
use mbe::DeclarativeMacro;
use parser::TopEntryPoint;
use span::{Edition, EditionedFileId, ErasedFileAstId, FileId, Span, SpanAnchor, SyntaxContext};
use std::fmt::Write;
use tt::{TextRange, TextSize};

// One cfg predicate and a closed set of explicitly supplied flags. Missing
// keys and platform probes have no implicit truth value. Validate *every*
// term, including subexpressions that a boolean evaluation might skip.
fn configuration(input: &str, settings: &str) -> Option<String> {
    use cfg_expr::{Expression, Predicate, TargetPredicate, targets};
    // The table in cfg-expr is generated from rustc 1.85.0. No host
    // defaults, file-based target specifications, or compiler invocation.
    let platform = match settings
        .lines()
        .find_map(|row| row.strip_prefix("@target="))
    {
        Some(name) => Some(targets::get_builtin_target_by_triple(name)?),
        None => None,
    };
    let expression = Expression::parse(input).ok()?;
    let value = |predicate: &Predicate<'_>| {
        let name = match predicate {
            // Cargo profiles may override the panic strategy. CPU features
            // and arbitrary --cfg flags aren't properties of a triple either.
            Predicate::Target(TargetPredicate::Panic(_)) => return None,
            Predicate::Target(term) => return Some(term.matches(platform?)),
            Predicate::Test => "@test",
            Predicate::Feature(name) => *name,
            _ => return None,
        };
        if name.is_empty() || (matches!(predicate, Predicate::Feature(_)) && name.contains('@')) {
            return None;
        }
        settings.lines().find_map(|row| {
            let (key, value) = row.split_once('=')?;
            (key == name).then_some(value == "1")
        })
    };
    if expression.predicates().any(|term| value(&term).is_none()) {
        return None;
    }
    let active: bool = expression.eval(|term| value(term).unwrap_or(false));
    Some(if active { "1" } else { "0" }.into())
}

const CAP: usize = 131072;
#[unsafe(no_mangle)]
pub static mut INPUT: [u8; CAP] = [0; CAP];

#[allow(deprecated)]
fn expand(decl: &str, args: &str, mode: u32) -> Option<String> {
    let items = mode & 8 != 0;
    let edition = if mode & 4 == 4 {
        Edition::Edition2024
    } else {
        Edition::Edition2021
    };
    let mode = mode & 3;
    if mode == 3 {
        return configuration(decl, args);
    }
    let ctx = SyntaxContext::root(edition);
    let anchor = |id| SpanAnchor {
        file_id: EditionedFileId::new(FileId::from_raw(id), edition),
        ast_id: ErasedFileAstId::from_raw(0),
    };
    let def = syntax_bridge::parse_to_token_tree(edition, anchor(0), ctx, decl)?;
    let rules = DeclarativeMacro::parse_macro_rules(&def, |_| edition);
    if rules.err().is_some() {
        return None;
    }
    if mode == 2 {
        return Some("\n".into());
    }
    let input = syntax_bridge::parse_to_token_tree(edition, anchor(1), ctx, args)?;
    let span = Span {
        range: TextRange::up_to(TextSize::of(args)),
        anchor: anchor(1),
        ctx,
    };
    let (tokens, _) = rules.expand(&input, |_| (), span, edition).result().ok()?;
    let entry = match mode {
        0 if items => TopEntryPoint::MacroItems,
        0 => TopEntryPoint::MacroStmts,
        1 => TopEntryPoint::Expr,
        _ => return None,
    };
    let (parsed, map) =
        syntax_bridge::token_tree_to_syntax_node(&tokens, entry, &mut |_| edition, edition);
    if !parsed.errors().is_empty() {
        return None;
    }
    let body = parsed.syntax_node().text().to_string();
    if body.len() > CAP {
        return None;
    }
    // Compact, unambiguous source map followed by the expanded token stream.
    let mut out = String::new();
    for (end, span) in map.iter() {
        let source = if span.anchor == anchor(0) { 0 } else { 1 };
        write!(
            out,
            "{},{},{};",
            u32::from(end),
            source,
            u32::from(span.range.start())
        )
        .ok()?;
        if out.len() > 4 * CAP {
            return None;
        }
    }
    out.push('\n');
    out.push_str(&body);
    Some(out)
}

#[unsafe(no_mangle)]
pub extern "C" fn run(len: u32, split: u32, mode: u32) -> u64 {
    if len as usize > CAP || split > len {
        return 0;
    }
    // The host sets INPUT before calling once. There are no reentrant imports.
    let data =
        unsafe { std::slice::from_raw_parts(std::ptr::addr_of!(INPUT).cast::<u8>(), len as usize) };
    let Ok(text) = std::str::from_utf8(data) else {
        return 0;
    };
    let Some((decl, args)) = text.split_at_checked(split as usize) else {
        return 0;
    };
    let Some(expanded) = expand(decl, args, mode) else {
        return 0;
    };
    let output = expanded.into_bytes().leak();
    ((output.as_ptr() as u64) << 32) | (output.len() as u64)
}
