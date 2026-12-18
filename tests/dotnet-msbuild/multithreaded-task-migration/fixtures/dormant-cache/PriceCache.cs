namespace Pricing;

/// <summary>
/// Caches prices loaded from the pricing service. Called from many web request threads.
/// </summary>
public class PriceCache
{
    private readonly Dictionary<string, decimal> _prices = new();
    private readonly Func<string, decimal> _load;

    public PriceCache(Func<string, decimal> load) => _load = load;

    public int Count => _prices.Count;

    public decimal GetPrice(string sku)
    {
        if (!_prices.TryGetValue(sku, out decimal price))
        {
            price = _load(sku);
            _prices[sku] = price;
        }

        return price;
    }

    public void Clear() => _prices.Clear();
}
