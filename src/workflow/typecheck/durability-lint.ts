import ts from 'typescript';

import type { DurabilityFinding, DurabilityRule } from './model.js';

/*
 * Static durability lint (ADR 0041). Pure: it reads only the compiler program it is given and
 * returns plain data. The analysis is lexical and per function: receivers and APIs are resolved by
 * their declarations, never by name, and a shape it does not recognize yields no finding. Callback
 * zones are also resolved within one file (#326): a zone property bound to an identifier applies to
 * the same-file `const` or function declaration it names, and a direct call from a zone walks the
 * same-file helper it names in that zone.
 *
 * QC005 keys literal effect IDs by ID namespace the way the runtime composes names (#327): a tree of
 * literal prefix paths ('', 'a/', 'a/b/') that `ctx.scope('a', ...)` and `ctx.within('a')` both
 * extend, so effects on a within view in a variable are checked too. An agent uses the namespace of the
 * context it was read or bound from, as it does at run time. A non-literal prefix starts a fresh
 * tree that is never compared with anything outside it. A literal prefix created deeper in a loop
 * than its receiver is reported at the prefix when a literal-ID effect runs under it.
 */

const contextEffects = new Set([
  'step',
  'sleep',
  'sleepUntil',
  'now',
  'budget',
  'decide',
  'wait',
  'poll',
  'ask',
  'approve',
  'readFile',
  'writeFile',
  'workflow',
  'merge',
  'worktree',
  'map',
]);
const clientEffects = new Set(['value', 'text', 'object', 'review']);
/** The context properties that give an agent client, or the roster of them. */
const agentProperties = new Set(['claude', 'codex', 'roster']);
const zoneProperties: Readonly<Record<string, ReadonlySet<string>>> = {
  StepDefinition: new Set(['run']),
  PollSource: new Set(['observe']),
  CommandPollSource: new Set(['done']),
  PollErrorPolicy: new Set(['classify', 'retryAfterMs']),
  // The inferred ctx.poll overload's options declare their own observe and done members.
  PollCallOptions: new Set(['observe', 'done']),
};
/** Every member name that can be a callback zone, to skip checker calls for other properties. */
const zoneMembers: ReadonlySet<string> = new Set(
  Object.values(zoneProperties).flatMap((members) => [...members]),
);
/** Zones reported under the source type their members mirror. */
const zoneAliases: Readonly<Record<string, string>> = {
  'PollCallOptions.observe': 'PollSource.observe',
  'PollCallOptions.done': 'CommandPollSource.done',
};
const iterationMethods = new Set([
  'map',
  'forEach',
  'flatMap',
  'filter',
  'reduce',
  'reduceRight',
  'some',
  'every',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'sort',
  'toSorted',
]);
const runtimeDirectory = '/workflow/runtime/';
const suppressionPattern =
  /^\s*\/\/\s*quiet-choir-ignore\s+(QC\d{3}(?:\s*,\s*QC\d{3})*)(?:\s+(.*))?$/;

/** A parsed `// quiet-choir-ignore QCnnn[, QCnnn] <reason>` line. @internal */
export interface DurabilitySuppression {
  readonly rules: readonly string[];
  /** Trimmed reason text; empty when the comment gives none. */
  readonly reason: string;
}

/** Parse one source line as a suppression comment; anything else is undefined. @internal */
export function parseDurabilitySuppression(line: string): DurabilitySuppression | undefined {
  const match = suppressionPattern.exec(line);
  if (!match?.[1]) return undefined;
  return {
    rules: match[1].split(',').map((rule) => rule.trim()),
    reason: (match[2] ?? '').trim(),
  };
}

function normalizedPath(fileName: string): string {
  return fileName.replaceAll('\\', '/');
}

function isRuntimeFile(fileName: string): boolean {
  const path = normalizedPath(fileName);
  const index = path.lastIndexOf(runtimeDirectory);
  if (index < 0) return false;
  const name = path.slice(index + runtimeDirectory.length);
  return !name.includes('/') && name.endsWith('.ts');
}

function isNodeTypes(fileName: string): boolean {
  return normalizedPath(fileName).includes('/@types/node/');
}

/** Name of the interface or type alias that declares a member, if any. */
function ownerName(declaration: ts.Node): string | undefined {
  for (let node = declaration.parent; !ts.isSourceFile(node); node = node.parent) {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return node.name.text;
    if (ts.isModuleBlock(node) || ts.isBlock(node) || ts.isClassLike(node)) return undefined;
  }
  return undefined;
}

function memberName(declaration: ts.Declaration): string | undefined {
  if (ts.isCallSignatureDeclaration(declaration)) return '()';
  if (ts.isConstructSignatureDeclaration(declaration)) return 'new()';
  const name = ts.getNameOfDeclaration(declaration);
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}

/** The outermost parenthesis, assertion, `satisfies` or non-null wrapper around an expression. */
function outermostWrapper(node: ts.Node): ts.Node {
  let outer = node;
  while (
    ts.isParenthesizedExpression(outer.parent) ||
    ts.isAsExpression(outer.parent) ||
    ts.isSatisfiesExpression(outer.parent) ||
    ts.isTypeAssertionExpression(outer.parent) ||
    ts.isNonNullExpression(outer.parent)
  )
    outer = outer.parent;
  return outer;
}

function hasFunctionBody(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return (
    (ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.body !== undefined
  );
}

function lineOf(node: ts.Node): number {
  const file = node.getSourceFile();
  return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

function contains(outer: ts.Node, inner: ts.Node): boolean {
  return outer.getStart() <= inner.getStart() && inner.end <= outer.end;
}

function skipParentheses(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  )
    current = current.expression;
  return current;
}

function terminates(statement: ts.Statement, loopExits = false): boolean {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true;
  if (loopExits && (ts.isBreakStatement(statement) || ts.isContinueStatement(statement)))
    return true;
  if (ts.isBlock(statement)) {
    const last = statement.statements.at(-1);
    return last !== undefined && terminates(last, loopExits);
  }
  return false;
}

/**
 * Whether an identifier is the target of an assignment, directly or inside a destructuring pattern,
 * or of a `for`-`in` or `for`-`of` loop. `++` and `--` do not type-check on a context or an agent.
 */
function isWriteTarget(identifier: ts.Identifier): boolean {
  let node: ts.Node = identifier;
  for (;;) {
    node = outermostWrapper(node);
    const { parent } = node;
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      return (
        parent.left === node &&
        operator >= ts.SyntaxKind.FirstAssignment &&
        operator <= ts.SyntaxKind.LastAssignment
      );
    }
    if (ts.isForInStatement(parent) || ts.isForOfStatement(parent))
      return parent.initializer === node;
    const pattern =
      ts.isArrayLiteralExpression(parent) ||
      ts.isObjectLiteralExpression(parent) ||
      ts.isSpreadElement(parent) ||
      ts.isSpreadAssignment(parent) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
      (ts.isShorthandPropertyAssignment(parent) && parent.name === node);
    if (!pattern) return false;
    node = parent;
  }
}

/** The direct child of `ancestor` on the path from `node`. */
function childOn(node: ts.Node, ancestor: ts.Node): ts.Node {
  let current = node;
  while (current.parent !== ancestor) current = current.parent;
  return current;
}

/** Whether two occurrences, `first` before `second`, can never both run in one execution. */
function exclusive(first: ts.Node, second: ts.Node): boolean {
  const ancestors = new Set<ts.Node>();
  // A source file's parent is undefined at run time, although the declared type omits it.
  for (
    let node = first as ts.Node | undefined;
    node !== undefined;
    node = node.parent as ts.Node | undefined
  )
    ancestors.add(node);
  let common: ts.Node = second;
  while (!ancestors.has(common)) common = common.parent;
  if (common === first || common === second) return false;
  const left = childOn(first, common);
  const right = childOn(second, common);
  if (ts.isIfStatement(common))
    return (
      (left === common.thenStatement && right === common.elseStatement) ||
      (left === common.elseStatement && right === common.thenStatement)
    );
  if (ts.isConditionalExpression(common))
    return (
      (left === common.whenTrue && right === common.whenFalse) ||
      (left === common.whenFalse && right === common.whenTrue)
    );
  if (ts.isCaseBlock(common) && ts.isCaseOrDefaultClause(left)) {
    const last = left.statements.at(-1);
    return last !== undefined && terminates(last, true);
  }
  // An if branch that ends in return or throw, in the same function as the later code, is
  // exclusive with that code. A return inside a nested function only leaves that function, so
  // crossing a function boundary discards the terminating ifs seen below it.
  let ends = false;
  for (let node: ts.Node = first; node !== common; node = node.parent) {
    if (ts.isFunctionLike(node)) {
      ends = false;
      continue;
    }
    const parent = node.parent;
    if (
      ts.isIfStatement(parent) &&
      (node === parent.thenStatement || node === parent.elseStatement) &&
      terminates(node as ts.Statement)
    )
      ends = true;
  }
  return ends;
}

interface CallInfo {
  readonly owner: string;
  readonly member: string;
  readonly declaration: ts.Declaration;
}

/** A literal scope or within prefix created inside a loop relative to its receiver's space. */
interface Origin {
  readonly call: ts.CallExpression;
  readonly prefix: string;
  /** The prefix call's callee text for messages, such as `ctx.within`. */
  readonly label: string;
}

interface Occurrence {
  readonly id: string;
  readonly call: ts.CallExpression;
  /** Inside a loop of its own namespace: deeper than the depth its space was entered at. */
  readonly inLoop: boolean;
  /** The loop-created literal prefixes the effect's ID runs under. */
  readonly origins: readonly Origin[];
}

/** The literal-ID effects recorded under one literal prefix path of a tree. */
interface Namespace {
  readonly occurrences: Occurrence[];
}

/**
 * The ID namespaces reachable from one unknown base, keyed by literal prefix path ('', 'a/',
 * 'a/b/'). A workflow function, a named-map item callback and a non-literal prefix each start one.
 */
type Tree = Map<string, Namespace>;

/** A view on one namespace of a tree, entered at a loop depth. */
interface Space {
  readonly tree: Tree;
  readonly path: string;
  /** The loop depth the space was entered at; deeper effects are inside a loop of it. */
  readonly baseDepth: number;
  /** Literal prefixes on the path that were created inside a loop, inherited by descendants. */
  readonly origins: readonly Origin[];
}

/** A resolved receiver: its space and the within views whose callbacks make it ambient. */
interface Receiver {
  readonly space: Space;
  /**
   * The registered within views bound in the frame its calls run under, ending with the view that owns
   * that frame; empty for a root receiver. An inline `X.within(...)` carries X's chain, since its
   * fresh runtime token matches no view.
   */
  readonly chain: readonly ts.Symbol[];
}

/** One visit of a function whose IDs are compared only within it; a zone walk revisits with another. */
interface Entry {
  readonly fn: ts.FunctionLikeDeclaration;
}

/** A variable that holds a `within(...)` result: its fixed space outside its own callbacks. */
interface View {
  readonly space: Space;
  readonly chain: readonly ts.Symbol[];
  readonly entry: Entry;
}

/**
 * Where an agent expression takes its ID prefix from. An agent read from a context identifier
 * follows that context at each call. One read from an inline `X.within(...)` keeps the space the
 * within call opened where it was evaluated.
 */
type AgentSource =
  | { readonly context: ts.Identifier }
  | { readonly space: Space; readonly entry: Entry | undefined };

interface State {
  /** Inside a workflow function or a function nested in one. */
  readonly workflow: boolean;
  /** The callback zone (StepDefinition.run, PollSource.observe, ...) the node is inside. */
  readonly zone: string | undefined;
  /**
   * The space root receivers name here, which follows the runtime's ambient scope path: that of the
   * workflow function, of the innermost scope or named-map item callback, or of a function that can
   * run under another prefix (see {@link separated}).
   */
  readonly ambient: Space | undefined;
  /**
   * Lexical loop depth. It only grows: loop bodies, standard-library iteration callbacks and
   * named-map item callbacks each add one.
   */
  readonly loopDepth: number;
  /**
   * QC005's root receiver: the context parameter of the innermost function that has any. Undefined
   * when that function has two or more, since they can have different prefixes.
   */
  readonly root: ts.Symbol | undefined;
  /**
   * Within views bound to the runtime frame here: their own calls use the ambient path, as the
   * runtime's bound context does. A callback entered through a view that is not bound here switches
   * to that view's frame and replaces them.
   */
  readonly active: ReadonlySet<ts.Symbol>;
  /**
   * Inside a scope, phase or named-map callback whose receiver did not resolve: which views the
   * runtime binds here is unknown, so registered views resolve to nothing and none are registered.
   * Root receivers still use the ambient path.
   */
  readonly frameUnknown: boolean;
  /** The visit of the function whose body the ambient space and the views here belong to. */
  readonly entry: Entry | undefined;
  /**
   * How a zone reached a function written outside it: a binding (`bound as run at line 12`) or the
   * first followed helper call (`reached through record() from line 21`). Undefined for a lexical
   * zone.
   */
  readonly via?: string | undefined;
}

/** A same-file function an identifier names. */
interface LocalFunction {
  readonly fn: ts.FunctionLikeDeclaration;
  readonly symbol: ts.Symbol;
}

/** The name of a named function expression, which is in scope only inside its own body. */
function selfNameOf(fn: ts.FunctionLikeDeclaration): ts.Identifier | undefined {
  return ts.isFunctionExpression(fn) ? fn.name : undefined;
}

/** A zone property whose value is an identifier naming a same-file function. */
interface Binding {
  readonly fn: ts.FunctionLikeDeclaration;
  readonly zone: string;
  readonly via: string;
}

/**
 * A function bound to at least one zone property. It is exclusive when every same-file reference
 * is a binding or a recursive call inside its own body, so it only ever runs as a callback.
 */
interface Bound {
  readonly zone: string;
  readonly via: string;
  readonly exclusive: boolean;
}

interface RawFinding {
  readonly rule: DurabilityRule;
  readonly node: ts.Node;
  readonly message: string;
}

/** The quiet-choir source roots in a program: src/ or dist/ above the WorkflowContext model. */
function quietChoirRoots(program: ts.Program): string[] {
  const roots: string[] = [];
  for (const file of program.getSourceFiles()) {
    const path = normalizedPath(file.fileName);
    const marker = `${runtimeDirectory}model.`;
    const index = path.lastIndexOf(marker);
    if (index < 0 || !isRuntimeFile(path)) continue;
    if (
      file.statements.some(
        (statement) =>
          ts.isInterfaceDeclaration(statement) && statement.name.text === 'WorkflowContext',
      )
    )
      roots.push(`${path.slice(0, index)}/`);
  }
  return roots;
}

/**
 * The source files the lint inspects: every non-declaration file outside node_modules and outside
 * quiet-choir's own source tree. @internal
 */
export function durabilityLintFiles(program: ts.Program): ts.SourceFile[] {
  const roots = quietChoirRoots(program);
  return program.getSourceFiles().filter((file) => {
    const path = normalizedPath(file.fileName);
    return (
      !file.isDeclarationFile &&
      !path.includes('/node_modules/') &&
      !roots.some((root) => path.startsWith(root))
    );
  });
}

class DurabilityLinter {
  readonly #program: ts.Program;
  readonly #checker: ts.TypeChecker;
  readonly #calls = new Map<ts.Node, CallInfo | undefined>();
  readonly #durable = new Map<ts.Node, boolean>();
  readonly #namespaces: Namespace[] = [];
  /** Per file: within views in variables, registered at their first visit outside a zone. */
  readonly #views = new Map<ts.Symbol, View>();
  /** Per file: agents and rosters in variables, registered like the views. */
  readonly #agents = new Map<ts.Symbol, AgentSource>();
  readonly #findings: RawFinding[] = [];
  /** Per file: zone properties bound to a same-file function, keyed by the property node. */
  readonly #bindings = new Map<ts.Node, Binding>();
  /** Per file: the zone and exclusivity of every bound function. */
  readonly #bound = new Map<ts.Node, Bound>();
  /** Per file: every identifier, by its text. */
  readonly #identifiers = new Map<string, ts.Identifier[]>();
  /** Per file: functions already walked in a zone from a binding or a call. */
  readonly #walked = new Set<ts.Node>();

  public constructor(program: ts.Program) {
    this.#program = program;
    this.#checker = program.getTypeChecker();
  }

  public lint(file: ts.SourceFile): RawFinding[] {
    this.#namespaces.length = 0;
    this.#views.clear();
    this.#agents.clear();
    this.#findings.length = 0;
    this.#prepare(file);
    const state: State = {
      workflow: false,
      zone: undefined,
      ambient: undefined,
      loopDepth: 0,
      root: undefined,
      active: new Set(),
      frameUnknown: false,
      entry: undefined,
    };
    ts.forEachChild(file, (child) => {
      this.#visit(child, state);
    });
    for (const namespace of this.#namespaces) this.#reportIds(namespace);
    this.#reportOrigins();
    return [...this.#findings];
  }

  #report(rule: DurabilityRule, node: ts.Node, message: string): void {
    this.#findings.push({ rule, node, message });
  }

  #isDefaultLibrary(declaration: ts.Node): boolean {
    return this.#program.isSourceFileDefaultLibrary(declaration.getSourceFile());
  }

  /** The declaration a call or `new` resolves to, when it is a member of a named type. */
  #resolve(node: ts.CallExpression | ts.NewExpression): CallInfo | undefined {
    if (this.#calls.has(node)) return this.#calls.get(node);
    let info: CallInfo | undefined;
    try {
      const declaration = this.#checker.getResolvedSignature(node)?.declaration;
      if (declaration && !ts.isJSDocSignature(declaration)) {
        const member = memberName(declaration);
        const owner =
          ts.isFunctionDeclaration(declaration) && member !== undefined
            ? ''
            : ownerName(declaration);
        if (member !== undefined && owner !== undefined) info = { owner, member, declaration };
      }
    } catch {
      info = undefined;
    }
    this.#calls.set(node, info);
    return info;
  }

  /** A quiet-choir call: a member of a runtime context, client or exec type. */
  #quietChoir(node: ts.CallExpression): CallInfo | undefined {
    const info = this.#resolve(node);
    return info && isRuntimeFile(info.declaration.getSourceFile().fileName) ? info : undefined;
  }

  /** Whether a call is a durable effect (checkpointed under an ID). */
  #isEffect(node: ts.CallExpression): boolean {
    const info = this.#quietChoir(node);
    if (!info) return false;
    switch (info.owner) {
      case 'WorkflowContext': {
        return contextEffects.has(info.member);
      }
      case 'ExecFunction': {
        return info.member === '()' || info.member === 'json';
      }
      case 'AgentClient':
      case 'RegisteredAgentClient':
      case 'ReviewingAgentClient': {
        return clientEffects.has(info.member);
      }
      case 'RosterDecider': {
        return info.member === 'decide';
      }
      default: {
        return false;
      }
    }
  }

  #contextMember(node: ts.CallExpression, member: string): CallInfo | undefined {
    const info = this.#quietChoir(node);
    return info?.owner === 'WorkflowContext' && info.member === member ? info : undefined;
  }

  #isWorkflowContext(node: ts.Node): boolean {
    try {
      return this.#isContextType(this.#checker.getTypeAtLocation(node), new Set());
    } catch {
      return false;
    }
  }

  /**
   * Whether a type is the runtime WorkflowContext or a subtype of it: an interface or class that
   * extends it, an intersection with it, or a type parameter constrained to one of those. Unions
   * are not accepted, so `WorkflowContext | undefined` is not a context.
   */
  #isContextType(type: ts.Type, visited: Set<ts.Type>): boolean {
    if (visited.has(type)) return false;
    visited.add(type);
    // A local `type Context = WorkflowContext` has its own aliasSymbol, but the type's symbol
    // still resolves to the interface, so accept either.
    if (
      [type.aliasSymbol, type.getSymbol()].some(
        (symbol) =>
          symbol?.getName() === 'WorkflowContext' &&
          (symbol.declarations ?? []).some(
            (declaration) =>
              ts.isInterfaceDeclaration(declaration) &&
              isRuntimeFile(declaration.getSourceFile().fileName),
          ),
      )
    )
      return true;
    if (type.isIntersection()) return type.types.some((part) => this.#isContextType(part, visited));
    if (type.flags & ts.TypeFlags.TypeParameter) {
      const constraint = this.#checker.getBaseConstraintOfType(type);
      return constraint !== undefined && constraint !== type
        ? this.#isContextType(constraint, visited)
        : false;
    }
    if (type.isClassOrInterface())
      return this.#checker.getBaseTypes(type).some((base) => this.#isContextType(base, visited));
    return false;
  }

  /** The callback zone a function literal fills, from its property's contextual declaration. */
  #zone(fn: ts.FunctionLikeDeclaration): string | undefined {
    if (ts.isMethodDeclaration(fn)) return this.#propertyZone(fn);
    const node = outermostWrapper(fn);
    return ts.isPropertyAssignment(node.parent) && node.parent.initializer === node
      ? this.#propertyZone(node.parent)
      : undefined;
  }

  /** The callback zone an object-literal property fills, from its contextual declaration. */
  #propertyZone(
    property: ts.PropertyAssignment | ts.ShorthandPropertyAssignment | ts.MethodDeclaration,
  ): string | undefined {
    if (!ts.isObjectLiteralExpression(property.parent)) return undefined;
    const name = property.name;
    if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) return undefined;
    if (!zoneMembers.has(name.text)) return undefined;
    try {
      const type = this.#checker.getContextualType(property.parent);
      if (!type) return undefined;
      for (const candidate of type.isUnion() ? type.types : [type]) {
        const symbol = this.#checker.getPropertyOfType(candidate, name.text);
        for (const declaration of symbol?.declarations ?? []) {
          const owner = ownerName(declaration);
          if (
            owner !== undefined &&
            zoneProperties[owner]?.has(name.text) === true &&
            isRuntimeFile(declaration.getSourceFile().fileName)
          )
            return zoneAliases[`${owner}.${name.text}`] ?? `${owner}.${name.text}`;
        }
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /**
   * The same-file function an identifier names: a function declaration with a body, or a `const`
   * whose initializer is an arrow function or function expression. Imports, other files, `let`,
   * `var`, parameters, destructuring and anything else resolve to nothing.
   */
  #localFunction(identifier: ts.Identifier): LocalFunction | undefined {
    try {
      const parent = identifier.parent;
      const symbol =
        ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
          ? this.#checker.getShorthandAssignmentValueSymbol(parent)
          : this.#checker.getSymbolAtLocation(identifier);
      if (!symbol || (symbol.flags & ts.SymbolFlags.Alias) !== 0) return undefined;
      const declarations = symbol.declarations ?? [];
      const file = identifier.getSourceFile();
      if (declarations.length === 0 || declarations.some((d) => d.getSourceFile() !== file))
        return undefined;
      const implementation = declarations.find(
        (declaration): declaration is ts.FunctionDeclaration =>
          ts.isFunctionDeclaration(declaration) && declaration.body !== undefined,
      );
      if (implementation) return { fn: implementation, symbol };
      const [declaration] = declarations;
      if (
        declarations.length !== 1 ||
        !declaration ||
        !ts.isVariableDeclaration(declaration) ||
        !ts.isIdentifier(declaration.name) ||
        !declaration.initializer ||
        !ts.isVariableDeclarationList(declaration.parent) ||
        (declaration.parent.flags & ts.NodeFlags.Const) === 0 ||
        (declaration.parent.flags & ts.NodeFlags.Using) !== 0
      )
        return undefined;
      const initializer = skipParentheses(declaration.initializer);
      return ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)
        ? { fn: initializer, symbol }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Index the file's identifiers, find the zone properties bound to same-file functions and decide,
   * for each bound function, whether it is exclusive (every same-file reference is a binding or a
   * recursive call inside its own body) or shared.
   */
  #prepare(file: ts.SourceFile): void {
    this.#bindings.clear();
    this.#bound.clear();
    this.#identifiers.clear();
    this.#walked.clear();
    const bindings: {
      readonly property: ts.Node;
      readonly identifier: ts.Identifier;
      readonly target: LocalFunction;
      readonly zone: string;
    }[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const list = this.#identifiers.get(node.text);
        if (list) list.push(node);
        else this.#identifiers.set(node.text, [node]);
      }
      if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
        const value = ts.isShorthandPropertyAssignment(node)
          ? node.name
          : skipParentheses(node.initializer);
        if (ts.isIdentifier(value)) {
          const zone = this.#propertyZone(node);
          const target = zone === undefined ? undefined : this.#localFunction(value);
          if (zone !== undefined && target)
            bindings.push({ property: node, identifier: value, target, zone });
        }
      }
      ts.forEachChild(node, collect);
    };
    collect(file);
    const bound = new Set<ts.Identifier>(bindings.map((binding) => binding.identifier));
    for (const { property, identifier, target, zone } of bindings) {
      const via = `bound as ${identifier.text} at line ${String(lineOf(property))}`;
      this.#bindings.set(property, { fn: target.fn, zone, via });
      if (this.#bound.has(target.fn)) continue;
      const declarationNames = new Set(
        (target.symbol.declarations ?? []).map((declaration) =>
          ts.getNameOfDeclaration(declaration),
        ),
      );
      const exclusive = (this.#identifiers.get(identifier.text) ?? []).every(
        (reference) =>
          declarationNames.has(reference) ||
          !this.#refersTo(reference, target.symbol) ||
          bound.has(reference) ||
          this.#isRecursiveCall(reference, target.fn),
      );
      // A named function expression's own name is a second way to reach it from inside its body.
      const selfName = selfNameOf(target.fn);
      const selfSymbol = selfName ? this.#symbolAt(selfName) : undefined;
      const selfExclusive =
        selfName === undefined ||
        (this.#identifiers.get(selfName.text) ?? []).every(
          (reference) =>
            reference === selfName ||
            (selfSymbol !== undefined && !this.#refersTo(reference, selfSymbol)) ||
            this.#isRecursiveCall(reference, target.fn),
        );
      this.#bound.set(target.fn, { zone, via, exclusive: exclusive && selfExclusive });
    }
  }

  /** The symbol at an identifier, or undefined when the checker cannot resolve it. */
  #symbolAt(identifier: ts.Identifier): ts.Symbol | undefined {
    try {
      return this.#checker.getSymbolAtLocation(identifier);
    } catch {
      return undefined;
    }
  }

  /**
   * Whether a reference is the callee of a direct call in the body of the function it names. A call
   * inside a closure nested in that function does not count: the closure can escape and outlive the step.
   */
  #isRecursiveCall(reference: ts.Identifier, fn: ts.FunctionLikeDeclaration): boolean {
    if (!contains(fn, reference)) return false;
    let owner: ts.Node = reference.parent;
    while (!ts.isFunctionLike(owner)) owner = owner.parent;
    if (owner !== fn) return false;
    let node: ts.Expression = reference;
    while (ts.isParenthesizedExpression(node.parent)) node = node.parent;
    const parent = node.parent;
    return ts.isCallExpression(parent) && parent.expression === node;
  }

  /** Whether an identifier refers to a symbol; an identifier the checker cannot resolve might. */
  #refersTo(identifier: ts.Identifier, symbol: ts.Symbol): boolean {
    try {
      const parent = identifier.parent;
      const resolved =
        ts.isShorthandPropertyAssignment(parent) && parent.name === identifier
          ? this.#checker.getShorthandAssignmentValueSymbol(parent)
          : ts.isExportSpecifier(parent)
            ? this.#checker.getExportSpecifierLocalTargetSymbol(parent)
            : this.#checker.getSymbolAtLocation(identifier);
      return resolved === symbol;
    } catch {
      return true;
    }
  }

  /**
   * Walk a same-file function's body in a zone that reaches it from a binding or a call. The body,
   * not the function node, is visited, so a helper with a WorkflowContext parameter keeps the zone.
   * Each function is walked once per file, which also stops recursion; an exclusive bound function
   * already has its zone at its definition.
   */
  #walkInZone(fn: ts.FunctionLikeDeclaration, state: State): void {
    if (this.#walked.has(fn) || this.#bound.get(fn)?.exclusive === true || !fn.body) return;
    this.#walked.add(fn);
    this.#visit(fn.body, state);
  }

  #enterFunction(fn: ts.FunctionLikeDeclaration, state: State): State {
    const contexts = fn.parameters.filter((parameter) => this.#isWorkflowContext(parameter));
    if (contexts.length > 0) {
      const [only] = contexts;
      return {
        ...separated(fn, state),
        workflow: true,
        zone: undefined,
        via: undefined,
        root:
          contexts.length === 1 && only ? this.#checker.getSymbolAtLocation(only.name) : undefined,
      };
    }
    const zone = this.#zone(fn);
    if (zone !== undefined) return { ...state, zone, via: undefined };
    const bound = this.#bound.get(fn);
    if (bound?.exclusive === true) return { ...state, zone: bound.zone, via: bound.via };
    // A parenthesized or asserted callback is still the call's argument.
    const wrapper = outermostWrapper(fn);
    const parent = wrapper.parent;
    if (ts.isCallExpression(parent)) {
      const index = parent.arguments.indexOf(wrapper as ts.Expression);
      if (index >= 0) {
        if (index === 1 && this.#contextMember(parent, 'scope'))
          return this.#enterScope(parent, state);
        if (index === 1 && this.#contextMember(parent, 'phase'))
          return this.#enterPhase(parent, state);
        if (this.#contextMember(parent, 'map'))
          return index === 3 ? this.#enterMapItem(parent, state) : state;
        if (this.#quietChoir(parent)) return state;
        // Only a standard-library iteration method or Array.from repeats its callback: a custom
        // method of the same name, or an unresolved (any-typed) receiver, is not a loop.
        const info = this.#resolve(parent);
        if (info && this.#isDefaultLibrary(info.declaration)) {
          // Every iteration method takes its per-item callback first; reduce's initial value and
          // map/forEach's thisArg are not repeated.
          if (iterationMethods.has(info.member) && index === 0) return looped(state);
          if (info.owner === 'ArrayConstructor' && info.member === 'from' && index === 1)
            return looped(state);
        }
      }
    }
    return this.#runsWhereWritten(fn) || this.#homeCalls(fn).length > 0
      ? state
      : separated(fn, state);
  }

  /**
   * Whether an inline function runs under the prefix of the code around it: it is called at once, or
   * it is passed to the standard library or a package (a function in a declaration file) without a
   * context. The workflow's own functions and quiet-choir can run a callback under another prefix.
   */
  #runsWhereWritten(fn: ts.FunctionLikeDeclaration): boolean {
    const wrapper = outermostWrapper(fn);
    const { parent } = wrapper;
    if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) return false;
    if (parent.expression === wrapper) return !fn.asteriskToken;
    const file = this.#resolve(parent)?.declaration.getSourceFile();
    return (
      file?.isDeclarationFile === true &&
      !isRuntimeFile(file.fileName) &&
      !(parent.arguments ?? []).some((argument) => this.#isWorkflowContext(argument))
    );
  }

  /** The function (or file) whose prefix a node runs under, past callbacks that run where written. */
  #home(node: ts.Node): ts.Node {
    let home = node.parent;
    while (!ts.isSourceFile(home) && (!hasFunctionBody(home) || this.#runsWhereWritten(home)))
      home = home.parent;
    return home;
  }

  /**
   * The direct calls of a named function (see {@link DurabilityLinter.#localFunction}) that run it
   * under the prefix of the body that declares it. Any other use, such as `ctx.scope('a', helper)`,
   * can run it under another prefix. A generator's body does not run at its call.
   */
  #homeCalls(fn: ts.FunctionLikeDeclaration): ts.CallExpression[] {
    const { parent } = outermostWrapper(fn);
    const declaration = ts.isVariableDeclaration(parent) ? parent : fn;
    const { name } = declaration;
    if (!name || !ts.isIdentifier(name) || fn.asteriskToken) return [];
    const target = this.#localFunction(name);
    if (target?.fn !== fn) return [];
    const home = this.#home(declaration);
    return (this.#identifiers.get(name.text) ?? []).flatMap((reference) => {
      const callee = outermostWrapper(reference);
      const call = callee.parent;
      return ts.isCallExpression(call) &&
        call.expression === callee &&
        this.#refersTo(reference, target.symbol) &&
        this.#home(call) === home
        ? [call]
        : [];
    });
  }

  /**
   * A scope callback runs under its receiver's space extended by the prefix, and under its
   * receiver's frame (see {@link enterFrame}). An unresolved receiver gives a fresh tree and an
   * unknown frame.
   */
  #enterScope(call: ts.CallExpression, state: State): State {
    const receiver = this.#calleeReceiver(call, state);
    return {
      ...state,
      ambient: receiver ? this.#derive(receiver.space, call, state) : fresh(state.loopDepth),
      ...enterFrame(state, receiver),
    };
  }

  /**
   * A phase body runs under its receiver's frame, as every bound-view callback does: root calls in
   * `a.phase(title, body)` use a's path, and a's own calls stay there. An unresolved receiver gives
   * a fresh tree and an unknown frame.
   */
  #enterPhase(call: ts.CallExpression, state: State): State {
    const receiver = this.#calleeReceiver(call, state);
    return {
      ...state,
      ambient: receiver ? receiver.space : fresh(state.loopDepth),
      ...enterFrame(state, receiver),
    };
  }

  /**
   * A named-map item callback repeats per item under an item prefix: a fresh tree one loop level
   * deeper, so a fixed-path view used in it is inside a loop. It runs under the map receiver's frame
   * (see {@link enterFrame}).
   */
  #enterMapItem(call: ts.CallExpression, state: State): State {
    const receiver = this.#calleeReceiver(call, state);
    const loopDepth = state.loopDepth + 1;
    return {
      ...state,
      loopDepth,
      ambient: fresh(loopDepth),
      ...enterFrame(state, receiver),
    };
  }

  /** The receiver of a method call such as `a.scope(...)`, when it resolves to a space. */
  #calleeReceiver(call: ts.CallExpression, state: State): Receiver | undefined {
    const callee = skipParentheses(call.expression);
    return ts.isPropertyAccessExpression(callee)
      ? this.#space(callee.expression, state)
      : undefined;
  }

  /**
   * Resolve a context expression to its space: a root parameter, a registered within view
   * of the same workflow function visit, or an inline `X.within(prefix)`. Anything else is unknown.
   */
  #space(expression: ts.Expression, state: State): Receiver | undefined {
    const node = skipParentheses(expression);
    if (ts.isIdentifier(node)) {
      const symbol = this.#symbolAt(node);
      if (!symbol) return undefined;
      if (state.root === symbol) return state.ambient && { space: state.ambient, chain: [] };
      const view = this.#views.get(symbol);
      if (!view || view.entry !== state.entry || state.frameUnknown) return undefined;
      // Inside its own scope or map callback, a bound view keeps the ambient descendant path.
      if (state.active.has(symbol))
        return state.ambient && { space: state.ambient, chain: view.chain };
      return { space: view.space, chain: view.chain };
    }
    if (ts.isCallExpression(node) && this.#contextMember(node, 'within')) {
      const base = this.#calleeReceiver(node, state);
      return base && { space: this.#derive(base.space, node, state), chain: base.chain };
    }
    return undefined;
  }

  /**
   * The space a scope or within call's prefix (its first argument) opens under a base space. A
   * literal prefix extends the base path and records the call as an origin when it is created deeper
   * in a loop than the base; any other prefix is unknown and starts a fresh tree.
   */
  #derive(base: Space, call: ts.CallExpression, state: State): Space {
    const prefix = call.arguments[0];
    if (!prefix || !(ts.isStringLiteral(prefix) || ts.isNoSubstitutionTemplateLiteral(prefix)))
      return fresh(state.loopDepth);
    const info = this.#quietChoir(call);
    const origins =
      state.loopDepth > base.baseDepth
        ? [
            ...base.origins,
            {
              call,
              prefix: prefix.text,
              label: info ? this.#label(call, info) : '.within',
            },
          ]
        : base.origins;
    return {
      tree: base.tree,
      path: `${base.path}${prefix.text}/`,
      baseDepth: state.loopDepth,
      origins,
    };
  }

  /**
   * Resolve an agent or roster expression to its source: `X.claude`, `X.codex`, `X.agent(name)`,
   * `X.roster`, an entry of a roster, `A.bind(...)` on another agent, or a registered variable.
   */
  #agentSource(expression: ts.Expression, state: State): AgentSource | undefined {
    const node = skipParentheses(expression);
    if (ts.isIdentifier(node)) {
      const symbol = this.#symbolAt(node);
      const source = symbol && this.#agents.get(symbol);
      // A fixed space is known under the same conditions as a view's (see #space).
      return source &&
        ('context' in source || (source.entry === state.entry && !state.frameUnknown))
        ? source
        : undefined;
    }
    if (ts.isCallExpression(node)) {
      const callee = skipParentheses(node.expression);
      if (!ts.isPropertyAccessExpression(callee)) return undefined;
      if (this.#contextMember(node, 'agent')) return this.#contextSource(callee.expression, state);
      return this.#quietChoir(node)?.member === 'bind'
        ? this.#agentSource(callee.expression, state)
        : undefined;
    }
    if (ts.isPropertyAccessExpression(node) && this.#isWorkflowContext(node.expression))
      return agentProperties.has(node.name.text)
        ? this.#contextSource(node.expression, state)
        : undefined;
    return ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
      ? this.#agentSource(node.expression, state)
      : undefined;
  }

  /** The source of an agent read from a context expression. */
  #contextSource(expression: ts.Expression, state: State): AgentSource | undefined {
    const context = skipParentheses(expression);
    if (ts.isIdentifier(context)) return { context };
    const receiver = this.#space(context, state);
    return receiver && { space: receiver.space, entry: state.entry };
  }

  /**
   * Register `name = <within call>` as a view, or `name = <agent>` as an agent, for a `const` or for
   * a `let` or `var` that keeps its initial value. Only the first visit outside a zone counts,
   * because zone walks revisit bodies; destructuring and parameters stay unknown.
   */
  #registerBinding(declaration: ts.VariableDeclaration, state: State): void {
    if (
      !state.entry ||
      !ts.isIdentifier(declaration.name) ||
      !declaration.initializer ||
      !ts.isVariableDeclarationList(declaration.parent) ||
      (declaration.parent.flags & ts.NodeFlags.Using) !== 0
    )
      return;
    const symbol = this.#symbolAt(declaration.name);
    if (!symbol || this.#views.has(symbol) || this.#agents.has(symbol)) return;
    const constant = (declaration.parent.flags & ts.NodeFlags.Const) !== 0;
    const initializer = skipParentheses(declaration.initializer);
    if (ts.isCallExpression(initializer) && this.#contextMember(initializer, 'within')) {
      const resolved = state.frameUnknown ? undefined : this.#space(initializer, state);
      // The chain is the frame the within call runs under plus the view itself, as
      // `NameScopes.bind` appends a token to the current bindings.
      if (resolved && (constant || this.#keepsValue(declaration.name, symbol)))
        this.#views.set(symbol, {
          space: resolved.space,
          chain: [...enterFrame(state, resolved).active, symbol],
          entry: state.entry,
        });
      return;
    }
    const source = this.#agentSource(initializer, state);
    if (source && (constant || this.#keepsValue(declaration.name, symbol)))
      this.#agents.set(symbol, source);
  }

  /** Whether a `let` or `var` is declared once and no reference in the file writes it. */
  #keepsValue(name: ts.Identifier, symbol: ts.Symbol): boolean {
    if (symbol.declarations?.length !== 1) return false;
    return !(this.#identifiers.get(name.text) ?? []).some(
      (reference) => isWriteTarget(reference) && this.#refersTo(reference, symbol),
    );
  }

  /** Record a literal-ID effect in its space's namespace. */
  #record(space: Space, id: string, call: ts.CallExpression, state: State): void {
    let namespace = space.tree.get(space.path);
    if (!namespace) {
      namespace = { occurrences: [] };
      space.tree.set(space.path, namespace);
      this.#namespaces.push(namespace);
    }
    namespace.occurrences.push({
      id,
      call,
      inLoop: state.loopDepth > space.baseDepth,
      origins: space.origins,
    });
  }

  #visit(node: ts.Node, state: State): void {
    if (hasFunctionBody(node)) {
      const inner = this.#enterFunction(node, state);
      ts.forEachChild(node, (child) => {
        this.#visit(child, inner);
      });
      return;
    }
    if (ts.isForStatement(node)) {
      if (node.initializer) this.#visit(node.initializer, state);
      const inner = looped(state);
      if (node.condition) this.#visit(node.condition, inner);
      if (node.incrementor) this.#visit(node.incrementor, inner);
      this.#visit(node.statement, inner);
      return;
    }
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      this.#visit(node.initializer, state);
      this.#visit(node.expression, state);
      this.#visit(node.statement, looped(state));
      return;
    }
    if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      const inner = looped(state);
      ts.forEachChild(node, (child) => {
        this.#visit(child, inner);
      });
      return;
    }
    if (ts.isVariableDeclaration(node) && state.zone === undefined)
      this.#registerBinding(node, state);
    const binding = this.#bindings.get(node);
    if (binding) this.#walkInZone(binding.fn, { ...state, zone: binding.zone, via: binding.via });
    try {
      if (ts.isCallExpression(node)) this.#call(node, state);
      else if (ts.isNewExpression(node)) this.#new(node, state);
      else if (ts.isPropertyAccessExpression(node)) this.#property(node, state);
      else if (ts.isTemplateSpan(node) || ts.isBinaryExpression(node)) this.#text(node);
    } catch {
      /* An unexpected shape yields no finding. */
    }
    ts.forEachChild(node, (child) => {
      this.#visit(child, state);
    });
  }

  #label(node: ts.CallExpression, info: CallInfo): string {
    const text = node.expression.getText();
    return text.length <= 40 && !text.includes('\n') ? text : `.${info.member}`;
  }

  #call(node: ts.CallExpression, state: State): void {
    const info = this.#quietChoir(node);
    const nondeterministic =
      state.workflow && state.zone === undefined && this.#nondeterminism(node);
    if (nondeterministic) this.#reportNondeterminism(node, nondeterministic);
    this.#race(node);
    if (state.zone !== undefined) this.#followHelper(node, state);
    if (!info) return;
    const effect = this.#isEffect(node);
    const label = this.#label(node, info);
    if (
      (effect ||
        (info.owner === 'WorkflowContext' &&
          (info.member === 'scope' || (info.member === 'phase' && hasBody(info))))) &&
      discarded(node)
    )
      this.#report(
        'QC001',
        node,
        `${label}(...) is not awaited: the runtime drains it and fails the run if it rejects, but the workflow never observes its result and later code cannot depend on it; await it.`,
      );
    if (effect && state.zone !== undefined)
      this.#report(
        'QC003',
        node,
        `${label}(...) inside a ${state.zone} callback${state.via === undefined ? '' : ` (${state.via})`} is a nested durable call, which the runtime rejects; use the callback's context.exec or move the call into the workflow body.`,
      );
    if (effect && state.zone === undefined) {
      const first = node.arguments[0];
      if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
        const space = this.#receiverSpace(node, info, state);
        if (space) this.#record(space, first.text, node, state);
      }
    }
  }

  /** From a zone, walk a direct call's same-file helper in that zone. */
  #followHelper(node: ts.CallExpression, state: State): void {
    const callee = skipParentheses(node.expression);
    if (!ts.isIdentifier(callee)) return;
    const target = this.#localFunction(callee);
    // Calling a generator only creates an iterator, so its body does not run at the call.
    if (!target || target.fn.asteriskToken) return;
    this.#walkInZone(target.fn, {
      ...state,
      via: state.via ?? `reached through ${callee.text}() from line ${String(lineOf(node))}`,
    });
  }

  /**
   * The space an effect call's receiver resolves to: a context, its `.exec` or `.exec.json`, or an
   * agent (see {@link DurabilityLinter.#agentSource}).
   */
  #receiverSpace(node: ts.CallExpression, info: CallInfo, state: State): Space | undefined {
    const callee = skipParentheses(node.expression);
    if (!ts.isPropertyAccessExpression(callee)) return undefined;
    const receiver = skipParentheses(callee.expression);
    if (info.owner === 'WorkflowContext') return this.#space(receiver, state)?.space;
    if (info.owner === 'ExecFunction') {
      if (info.member === '()')
        return callee.name.text === 'exec' ? this.#space(receiver, state)?.space : undefined;
      return ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'exec'
        ? this.#space(receiver.expression, state)?.space
        : undefined;
    }
    const source = this.#agentSource(receiver, state);
    if (!source) return undefined;
    return 'context' in source ? this.#space(source.context, state)?.space : source.space;
  }

  #reportIds(namespace: Namespace): void {
    const { occurrences } = namespace;
    occurrences.forEach((occurrence, index) => {
      if (occurrence.inLoop) {
        this.#report(
          'QC005',
          occurrence.call,
          `Literal ID '${occurrence.id}' is inside a loop of its ID namespace, so every iteration reuses it; derive it per item with ctx.id(...), or use ctx.within, ctx.scope or a named ctx.map.`,
        );
        return;
      }
      const earlier = occurrences
        .slice(0, index)
        .find(
          (candidate) =>
            candidate.id === occurrence.id && !this.#exclusive(candidate.call, occurrence.call),
        );
      if (earlier) {
        const sourceFile = earlier.call.getSourceFile();
        const line =
          sourceFile.getLineAndCharacterOfPosition(earlier.call.getStart(sourceFile)).line + 1;
        this.#report(
          'QC005',
          occurrence.call,
          `Literal ID '${occurrence.id}' is already used at line ${String(line)} in this ID namespace; give each effect a unique ID, or use ctx.within or ctx.scope.`,
        );
      }
    });
  }

  /**
   * Whether two effects can never both run in one execution. An effect in a helper runs where the
   * helper is called, so it is also judged from the calls in {@link DurabilityLinter.#homeCalls}.
   */
  #exclusive(a: ts.Node, b: ts.Node): boolean {
    if (a.getStart() <= b.getStart() ? exclusive(a, b) : exclusive(b, a)) return true;
    const fromCalls = (inner: ts.Node, other: ts.Node): boolean => {
      for (let node = inner.parent; !contains(node, other); node = node.parent) {
        const calls = hasFunctionBody(node) ? this.#homeCalls(node) : [];
        if (calls.length > 0) return calls.every((call) => this.#exclusive(call, other));
      }
      return false;
    };
    return fromCalls(a, b) || fromCalls(b, a);
  }

  /** Report each loop-created literal prefix once, at the prefix, if a literal-ID effect runs under it. */
  #reportOrigins(): void {
    const hits = new Map<ts.CallExpression, { origin: Origin; occurrence: Occurrence }>();
    for (const namespace of this.#namespaces)
      for (const occurrence of namespace.occurrences)
        for (const origin of occurrence.origins) {
          const hit = hits.get(origin.call);
          if (!hit || occurrence.call.getStart() < hit.occurrence.call.getStart())
            hits.set(origin.call, { origin, occurrence });
        }
    for (const { origin, occurrence } of hits.values())
      this.#report(
        'QC005',
        origin.call,
        `Literal prefix '${origin.prefix}' in ${origin.label}(...) is inside a loop, so every iteration reuses the literal IDs under it (such as '${occurrence.id}' at line ${String(lineOf(occurrence.call))}); derive the prefix per item with ctx.id(...), or use a named ctx.map.`,
      );
  }

  #new(node: ts.NewExpression, state: State): void {
    if (!state.workflow || state.zone !== undefined) return;
    if ((node.arguments?.length ?? 0) > 0) return;
    const info = this.#resolve(node);
    if (
      info?.owner === 'DateConstructor' &&
      info.member === 'new()' &&
      this.#isDefaultLibrary(info.declaration)
    )
      this.#reportNondeterminism(node, { api: 'new Date()', use: 'ctx.now' });
  }

  #property(node: ts.PropertyAccessExpression, state: State): void {
    if (!state.workflow || state.zone !== undefined || node.name.text !== 'env') return;
    const symbol = this.#checker.getSymbolAtLocation(node.name);
    if (
      (symbol?.declarations ?? []).some(
        (declaration) =>
          ownerName(declaration) === 'Process' && isNodeTypes(declaration.getSourceFile().fileName),
      )
    )
      this.#reportNondeterminism(node, {
        api: 'process.env',
        use: 'workflow input or a ctx.step',
      });
  }

  /**
   * Report a captured command stream that a template literal, `+` or `+=` turns into text. One that
   * was longer than its cap is an `OutputExcerpt`, whose text is `[object Object]`, and TypeScript
   * accepts it there. A tagged template passes the value to its tag, so it is left alone.
   */
  #text(node: ts.TemplateSpan | ts.BinaryExpression): void {
    let operands: readonly ts.Expression[];
    if (ts.isTemplateSpan(node)) {
      if (ts.isTaggedTemplateExpression(node.parent.parent)) return;
      operands = [node.expression];
    } else {
      const operator = node.operatorToken.kind;
      if (operator !== ts.SyntaxKind.PlusToken && operator !== ts.SyntaxKind.PlusEqualsToken)
        return;
      operands = [node.left, node.right];
    }
    for (const operand of operands) {
      if (!this.#mayBeExcerpt(operand)) continue;
      const text = operand.getText();
      const label = text.length <= 40 && !text.includes('\n') ? text : 'This captured stream';
      this.#report(
        'QC007',
        operand,
        `${label} is { head, tail, omittedBytes } when the command prints more than its cap, and becomes '[object Object]' in this text; pass overflow: 'fail' to the command to get the whole output or a failure, or use std.text.excerpt(...) to show the gap.`,
      );
    }
  }

  /** Whether the type of an expression is, or is a union with, the runtime's `OutputExcerpt`. */
  #mayBeExcerpt(expression: ts.Expression): boolean {
    const type = this.#checker.getTypeAtLocation(expression);
    return (type.isUnion() ? type.types : [type]).some((part) =>
      (this.#checker.getPropertyOfType(part, 'omittedBytes')?.declarations ?? []).some(
        (declaration) =>
          ownerName(declaration) === 'OutputExcerpt' &&
          isRuntimeFile(declaration.getSourceFile().fileName),
      ),
    );
  }

  #nondeterminism(node: ts.CallExpression): { api: string; use: string } | undefined {
    const info = this.#resolve(node);
    if (!info) return undefined;
    const file = info.declaration.getSourceFile().fileName;
    const library = this.#isDefaultLibrary(info.declaration);
    if (info.owner === 'DateConstructor' && library) {
      if (info.member === 'now') return { api: 'Date.now()', use: 'ctx.now' };
      if (info.member === '()' && node.arguments.length === 0)
        return { api: 'Date()', use: 'ctx.now' };
    }
    if (info.owner === 'Math' && info.member === 'random' && library)
      return { api: 'Math.random()', use: 'a ctx.step' };
    if (info.owner === 'Performance' && info.member === 'now' && (library || isNodeTypes(file)))
      return { api: 'performance.now()', use: 'ctx.now' };
    if (info.member === 'randomUUID' && (library || isNodeTypes(file)))
      return { api: 'crypto.randomUUID()', use: 'a ctx.step' };
    if (
      ts.isFunctionDeclaration(info.declaration) &&
      info.member.endsWith('Sync') &&
      normalizedPath(file).endsWith('/@types/node/fs.d.ts')
    )
      return { api: `${info.member}()`, use: 'ctx.readFile, ctx.exec or a ctx.step' };
    return undefined;
  }

  #reportNondeterminism(node: ts.Node, found: { api: string; use: string }): void {
    this.#report(
      'QC002',
      node,
      `${found.api} in the workflow body is not recorded, so a resume can read a different value and change control flow or step input; use ${found.use} instead.`,
    );
  }

  #race(node: ts.CallExpression): void {
    const callee = skipParentheses(node.expression);
    if (
      !ts.isPropertyAccessExpression(callee) ||
      (callee.name.text !== 'race' && callee.name.text !== 'any')
    )
      return;
    const info = this.#resolve(node);
    if (info?.owner !== 'PromiseConstructor' || !this.#isDefaultLibrary(info.declaration)) return;
    if (!node.arguments.some((argument) => this.#containsDurable(argument, new Set()))) return;
    this.#report(
      'QC004',
      node,
      `Promise.${callee.name.text} over durable calls picks a winner by completion order, which a resume can change; use ctx.wait for one durable choice among a signal, poll or deadline.`,
    );
  }

  #containsDurable(node: ts.Node, seen: Set<ts.Node>): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    const cached = this.#durable.get(node);
    if (cached !== undefined) return cached;
    let found = false;
    if (ts.isCallExpression(node) && this.#isEffect(node)) found = true;
    else if (ts.isIdentifier(node)) {
      const symbol = this.#checker.getSymbolAtLocation(node);
      found = (symbol?.declarations ?? []).some(
        (declaration) =>
          ts.isVariableDeclaration(declaration) &&
          declaration.initializer !== undefined &&
          this.#containsDurable(declaration.initializer, seen),
      );
    }
    if (!found)
      found =
        ts.forEachChild(node, (child) => (this.#containsDurable(child, seen) ? true : undefined)) ??
        false;
    this.#durable.set(node, found);
    return found;
  }
}

/** A space that starts a fresh tree at a loop depth. */
function fresh(depth: number): Space {
  return { tree: new Map(), path: '', baseDepth: depth, origins: [] };
}

/**
 * The state in a function that can run under another prefix than the code around it: its IDs are
 * compared only with each other, and views from outside it are unknown.
 */
function separated(fn: ts.FunctionLikeDeclaration, state: State): State {
  return {
    ...state,
    ambient: fresh(state.loopDepth),
    active: new Set(),
    frameUnknown: false,
    entry: { fn },
  };
}

/** One loop level deeper. */
function looped(state: State): State {
  return { ...state, loopDepth: state.loopDepth + 1 };
}

/**
 * The frame after a call through this receiver, following `NameScopes.bound`: a root receiver, or a
 * view already bound here, keeps the current frame; any other view switches to its own frame, whose
 * bindings are exactly its chain. An inline `X.within(...)` mints a fresh token that no view names,
 * so X's chain gives the same result. An unresolved receiver may be any view, so the frame becomes
 * unknown.
 */
function enterFrame(
  state: State,
  receiver: Receiver | undefined,
): Pick<State, 'active' | 'frameUnknown'> {
  if (!receiver) return { active: state.active, frameUnknown: true };
  const view = receiver.chain.at(-1);
  return view === undefined || state.active.has(view)
    ? { active: state.active, frameUnknown: state.frameUnknown }
    : { active: new Set(receiver.chain), frameUnknown: false };
}

function hasBody(info: CallInfo): boolean {
  const declaration = info.declaration as ts.SignatureDeclaration;
  return declaration.parameters.some(
    (parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === 'body',
  );
}

/** Whether a call's promise is dropped: `void`ed or an expression statement, through then chains. */
function discarded(call: ts.CallExpression): boolean {
  let node: ts.Node = call;
  for (;;) {
    const parent = node.parent;
    if (ts.isParenthesizedExpression(parent)) node = parent;
    else if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === node &&
      ['then', 'catch', 'finally'].includes(parent.name.text) &&
      ts.isCallExpression(parent.parent) &&
      parent.parent.expression === parent
    )
      node = parent.parent;
    else return ts.isVoidExpression(parent) || ts.isExpressionStatement(parent);
  }
}

function suppressed(file: ts.SourceFile, line: number, rule: DurabilityRule): boolean {
  if (line < 2) return false;
  const starts = file.getLineStarts();
  const start = starts[line - 2];
  const end = starts[line - 1];
  if (start === undefined || end === undefined) return false;
  const text = file.text.slice(start, end).replace(/\r?\n$/, '');
  return parseDurabilitySuppression(text)?.rules.includes(rule) === true;
}

/**
 * Lint every workflow source file of a type-checked program for replay hazards (QC001-QC005) and
 * for captured streams used as text (QC007), and return findings sorted by file, line, column and
 * rule. A `// quiet-choir-ignore QCnnn[, QCnnn] <reason>` line directly before a finding's line silences
 * the listed rules for findings that start on that line.
 */
export function lintDurability(program: ts.Program): DurabilityFinding[] {
  const linter = new DurabilityLinter(program);
  const findings = new Map<string, DurabilityFinding>();
  for (const file of durabilityLintFiles(program)) {
    for (const raw of linter.lint(file)) {
      const position = file.getLineAndCharacterOfPosition(raw.node.getStart(file));
      const line = position.line + 1;
      if (suppressed(file, line, raw.rule)) continue;
      const finding: DurabilityFinding = {
        rule: raw.rule,
        file: file.fileName,
        line,
        column: position.character + 1,
        message: raw.message,
      };
      // A zone walk can revisit a node the definition walk saw; the first report wins.
      const key = `${finding.file}\0${String(line)}\0${String(finding.column)}\0${finding.rule}`;
      if (!findings.has(key)) findings.set(key, finding);
    }
  }
  return [...findings.values()].sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      a.line - b.line ||
      a.column - b.column ||
      (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0),
  );
}
