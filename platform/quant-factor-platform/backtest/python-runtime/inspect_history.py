"""仅读取源码语法树，不导入策略及其依赖，不执行用户代码。"""
import ast
import json
import sys


def literal(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, (str, int)):
        return node.value
    if isinstance(node, (ast.Tuple, ast.List)):
        values = [literal(x) for x in node.elts]
        if all(isinstance(x, str) for x in values):
            return values
    return None


def examine(text):
    tree = ast.parse(text, filename='strategy.py')
    aliases, modules, calls = {}, set(), []
    functions = {n.name for n in tree.body if isinstance(n, ast.FunctionDef)}
    for n in ast.walk(tree):
        if isinstance(n, ast.ImportFrom) and n.module in ('mquant_api', 'jqdata'):
            for sym in n.names:
                aliases[sym.asname or sym.name] = sym.name
        elif isinstance(n, ast.Import):
            modules.update(s.asname or s.name for s in n.names if s.name in ('mquant_api', 'jqdata'))
    for n in ast.walk(tree):
        if not isinstance(n, ast.Call):
            continue
        if isinstance(n.func, ast.Name):
            if n.func.id in functions:
                continue
            name = aliases.get(n.func.id, n.func.id)
        elif (isinstance(n.func, ast.Attribute) and isinstance(n.func.value, ast.Name)
              and n.func.value.id in modules):
            name = n.func.attr
        else:
            continue
        if name not in ('get_history', 'get_universe', 'get_fundamentals', 'get_money_flow',
                        'get_price', 'get_bars', 'run_daily', 'get_index_stocks'):
            continue
        args = {kw.arg: literal(kw.value) for kw in n.keywords if kw.arg}
        for k, value in zip(('universe_id',) if name == 'get_universe' else ('securities', 'fields', 'count'), n.args):
            args[k] = literal(value)
        calls.append({'name': name, 'line': n.lineno, 'args': args})
    return {'functions': sorted(functions), 'calls': calls}


if __name__ == '__main__':
    try:
        print(json.dumps(examine(sys.stdin.buffer.read().decode('utf8')), ensure_ascii=True))
    except SyntaxError as error:
        print(json.dumps({'syntaxLine': error.lineno or 1}))
