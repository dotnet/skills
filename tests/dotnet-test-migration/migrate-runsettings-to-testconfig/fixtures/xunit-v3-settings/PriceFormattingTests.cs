using System.Globalization;
using Xunit;

namespace Localization.Tests;

public class PriceFormattingTests
{
    [Fact]
    public void Price_UsesFrenchDecimalSeparator()
        => Assert.Equal("12,50", 12.5m.ToString("0.00", CultureInfo.CurrentCulture));

    [Fact]
    public void Culture_IsFrench()
        => Assert.Equal("fr-FR", CultureInfo.CurrentCulture.Name);
}
