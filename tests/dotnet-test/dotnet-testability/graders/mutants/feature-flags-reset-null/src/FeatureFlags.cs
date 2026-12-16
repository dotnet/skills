namespace Features;

public static class FeatureFlags
{
    private static readonly AsyncLocal<Scope?> Current = new();

    public static bool IsEnabled(string name)
    {
        for (var scope = Current.Value; scope is not null; scope = scope.Parent)
        {
            if (scope.Name == name)
                return string.Equals(scope.Value, "true", StringComparison.OrdinalIgnoreCase);
        }

        return string.Equals(
            Environment.GetEnvironmentVariable(name),
            "true",
            StringComparison.OrdinalIgnoreCase);
    }

    public static IDisposable Override(string name, string? value)
    {
        var scope = new Scope(name, value, Current.Value);
        Current.Value = scope;
        return scope;
    }

    private sealed class Scope(string name, string? value, Scope? parent) : IDisposable
    {
        public string Name { get; } = name;
        public string? Value { get; } = value;
        public Scope? Parent { get; } = parent;

        public void Dispose() => Current.Value = null;
    }
}
