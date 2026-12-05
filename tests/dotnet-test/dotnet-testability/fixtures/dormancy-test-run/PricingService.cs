namespace Contoso.Billing;

public static class PricingService
{
    public static decimal ApplyBulkDiscount(int quantity, decimal unitPrice)
    {
        var subtotal = quantity * unitPrice;
        return quantity > 10 ? subtotal * 0.9m : subtotal;
    }

    public static decimal CouponDiscount(string? code, decimal amount)
    {
        return code!.Trim().ToUpperInvariant() == "SAVE10" ? amount * 0.1m : 0m;
    }
}
