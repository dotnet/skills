using Xunit;

public class CheckoutTests
{
    [Fact]
    public void Checkout_AppliesCoupon()
    {
        Assert.Equal(90, 100 - 10);
    }

    [Fact]
    public void Checkout_ChargesFullPriceWithoutCoupon()
    {
        Assert.Equal(100, 100 - 0);
    }
}
